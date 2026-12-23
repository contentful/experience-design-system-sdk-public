import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setEnv } from './env.js';

// The stand-in for the `claude` CLI. The pipeline already lets EDS_AGENT_BINARY_CLAUDE point at another binary, so this
// is a real subprocess the real code spawns, parses and times out. It answers `auth status --json`, and for every other
// call it reads the prompt, works out which skill it is for and answers with the tool-call lines that skill's parser
// expects: as plain text, or as Claude's stream-json events when the call asks for `--output-format stream-json`.

export interface FakeAgent {
  /** What the pipeline was asked to run, one skill name per call, in order. */
  calls(): Promise<string[]>;
  prompts(): Promise<Array<{ skill: string; prompt: string }>>;
  stop(): Promise<void>;
}

// Plain CommonJS, because it is written to a file with no extension and run by node.
const SCRIPT = String.raw`
const { appendFileSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2);
const note = (skill) => process.env.FAKE_AGENT_CALLS && appendFileSync(process.env.FAKE_AGENT_CALLS, skill + '\n');
const lines = [];
const say = (value) => lines.push(JSON.stringify(value));
const flag = (name) => args.indexOf(name);
const streamJson = flag('--output-format') !== -1 && args[flag('--output-format') + 1] === 'stream-json';
const sessionId = flag('--resume') !== -1 ? args[flag('--resume') + 1] : randomUUID();
const event = (value) => process.stdout.write(JSON.stringify(value) + '\n');
function answer() {
  const text = lines.join('\n');
  if (!streamJson) return text && process.stdout.write(text + '\n');
  const final = text || 'Nothing to report.';
  event({ type: 'system', subtype: 'init', session_id: sessionId });
  event({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'text', text: final }] } });
  event({ type: 'result', subtype: 'success', session_id: sessionId, result: final, is_error: false });
}

process.on('uncaughtException', (error) => { note('crash ' + error.message); process.exit(1); });
if (args[0] === 'auth') {
  event({ loggedIn: true });
  process.exit(0);
}

// The prompt arrives on stdin for some skills and as the last argument for the rest.
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (stdin += chunk));
process.stdin.on('end', () => {
  const prompt = stdin || args[args.length - 1] || '';
  if (process.env.FAKE_AGENT_DUMP) writeFileSync(process.env.FAKE_AGENT_DUMP + '/prompt-' + Date.now() + '-' + process.pid + '.txt', prompt);
  const skill = pickSkill(prompt);
  if (skill) {
    if (process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS !== '1') note('without isolation');
    if (process.env.FAKE_AGENT_PROMPTS) writeFileSync(process.env.FAKE_AGENT_PROMPTS + '/' + skill.name + '-' + process.pid + '.txt', prompt);
    skill(prompt);
    return answer();
  }
  note('unknown');
  process.stderr.write('fake agent: no answer is scripted for this prompt\n');
  process.exit(1);
});

function pickSkill(prompt) {
  if (prompt.includes('select_component') && prompt.includes('reject_component')) return selectComponents;
  if (prompt.includes('map_token_prop')) return mapTokens;
  if (prompt.includes('classify_prop') && prompt.includes('classify_slot')) return generateComponents;
  if (prompt.includes('set_token') && prompt.includes('set_group')) return generateTokens;
  return undefined;
}

// Selection: the components arrive as a JSON array in the prompt; every one of them renders visible UI, so all are kept.
function selectComponents(prompt) {
  note('select');
  const json = prompt.match(/\x60\x60\x60json\n([\s\S]*?)\n\x60\x60\x60/);
  const components = json ? JSON.parse(json[1]) : [];
  const read = prompt.match(/READ stands for: (.*)\n/);
  if (read && args.includes('--allowedTools=Bash(' + read[1] + ':*)')) {
    const [runner, ...script] = read[1].split(' ');
    for (const component of components) execFileSync(runner, [...script, 'component', component.id], { stdio: 'ignore' });
  }
  for (const component of components) say({ tool: 'select_component', id: component.id, name: component.key, reason: 'renders visible UI', confidence: 5 });
}

// Token mapping only narrows which tokens a prop accepts when the source says so outright, and these sources do not.
function mapTokens() {
  note('map-tokens');
}

function generateComponents(prompt) {
  note('generate-components');
  const blocks = [...prompt.matchAll(/\x60\x60\x60json\n([\s\S]*?)\n\x60\x60\x60/g)].map((match) => {
    try {
      return JSON.parse(match[1]);
    } catch {
      return null;
    }
  });
  const keys = blocks.find((block) => Array.isArray(block) && block.length > 0 && block[0].id && block[0].key) || [];
  const read = prompt.match(/READ stands for: (.*)\n/);
  if (!read || !args.includes('--allowedTools=Bash(' + read[1] + ':*)')) return;
  const [runner, ...script] = read[1].split(' ');
  for (const key of keys) {
    const component = JSON.parse(execFileSync(runner, [...script, 'component', key.id], { encoding: 'utf8' }));
    say({ tool: 'classify_component', description: 'The ' + component.name + ' component.', rationale: { description: 'Renders visible UI.', props: 'Every prop is classified.', slots: 'Every slot is classified.' } });
    for (const prop of component.props) say(classifyProp(prop));
    for (const slot of component.slots || []) say({ tool: 'classify_slot', slot: slot.name, required: false, allowed_components: [], description: 'What goes inside ' + component.name + '.', rationale: 'Kept so editors can compose it.' });
    if (component.name !== process.env.FAKE_AGENT_FAIL) continue;
    say({ tool: 'classify_slot', slot: 'ghost', required: false, allowed_components: [], description: 'Not in the source.', rationale: 'Invented.' });
    const check = JSON.parse(execFileSync(runner, [...script, 'validate', key.id, ...lines], { encoding: 'utf8' }));
    note('validate ' + (check.valid ? 'valid' : 'invalid'));
  }
}

function classifyProp(prop) {
  const base = { tool: 'classify_prop', prop: prop.name, required: Boolean(prop.required), description: 'The ' + prop.name + '.', reason: 'Scripted classification.' };
  if (Array.isArray(prop.allowedValues) && prop.allowedValues.length > 0) return { ...base, cdf_type: 'string', cdf_category: 'design', values: prop.allowedValues };
  if (/boolean/.test(prop.type || '')) return { ...base, cdf_type: 'boolean', cdf_category: 'state' };
  const tokenKind = /color/i.test(prop.name) ? 'color' : /spacing|radius|gap|size/i.test(prop.name) ? 'dimension' : null;
  if (tokenKind) return { ...base, cdf_type: 'token', cdf_category: 'design', token_kind: tokenKind };
  return { ...base, cdf_type: 'string', cdf_category: prop.category === 'design' ? 'design' : 'content' };
}

// A stable colour per name, so the same token file always gives the same tokens.
function colorFor(name) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) % 0xffffff;
  return '#' + hash.toString(16).padStart(6, '0');
}

const SIZES = { spacing: ['4px', '8px', '16px', '24px', '32px'], text: ['0.875rem', '1rem', '1.25rem', '1.5rem'], radius: ['2px', '4px', '8px'] };

function generateTokens(prompt) {
  note('generate-tokens');
  const found = [...prompt.matchAll(/"([a-zA-Z]+)\.([A-Za-z0-9]+)":\s*"var\(--[a-z0-9-]+\)"/g)];
  const groups = [...new Set(found.map((m) => m[1]))];
  const index = {};
  for (const group of groups) {
    say({ tool: 'set_group', path: group, description: group + ' tokens' });
  }
  for (const [, group, name] of found) {
    index[group] = (index[group] || 0) + 1;
    const value = group === 'color' ? colorFor(name) : (SIZES[group] || ['1px'])[(index[group] - 1) % (SIZES[group] || ['1px']).length];
    say({ tool: 'set_token', path: group + '.' + name, type: group === 'color' ? 'color' : 'dimension', value, description: name });
  }
}
`;

export async function startFakeAgent(): Promise<FakeAgent> {
  const dir = await mkdtemp(join(tmpdir(), 'e2e-agent-'));
  const binary = join(dir, 'claude');
  const callsFile = join(dir, 'calls.log');
  // The shebang names node itself: through `env`, a large prompt argument gets the process killed before it starts.
  await writeFile(binary, `#!${process.execPath}${SCRIPT}`, { mode: 0o755 });
  await chmod(binary, 0o755);
  await writeFile(callsFile, '');
  const promptsDir = join(dir, 'prompts');
  await mkdir(promptsDir);

  const restoreEnv = setEnv({
    EDS_AGENT_BINARY_CLAUDE: binary,
    FAKE_AGENT_CALLS: callsFile,
    FAKE_AGENT_PROMPTS: promptsDir,
  });

  return {
    calls: async () => (await readFile(callsFile, 'utf8')).split('\n').filter(Boolean),
    prompts: async () =>
      Promise.all(
        (await readdir(promptsDir)).map(async (file) => ({
          skill: file.slice(0, file.indexOf('-')),
          prompt: await readFile(join(promptsDir, file), 'utf8'),
        })),
      ),
    stop: async () => {
      restoreEnv();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
