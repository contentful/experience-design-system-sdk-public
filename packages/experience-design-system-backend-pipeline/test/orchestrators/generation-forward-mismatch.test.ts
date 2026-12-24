import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as sessionDb from '../../src/persistence/src/session/repositories/db.js';
import { runGenerateComponentsSession } from '../../src/orchestrators/run-generate-components-session/run-generate-components-session.js';
import { decisionsAgree } from '../../src/orchestrators/run-generate-components-session/helpers/check-prop-forwards.js';
import type { GenerateComponentsProgress } from '../../src/orchestrators/run-generate-components-session/types.js';
import type { AgentInvoker, InvokeAgentOptions } from '../../src/agents/types/invoker.js';
import type { AgentRunResult } from '../../src/agents/types/agent-run.js';

const invoke = vi.hoisted(() => vi.fn<AgentInvoker['invoke']>());

vi.mock('../../src/agents/invoker/create-local-cli-agent-invoker.js', () => ({
  createLocalCliAgentInvoker: () => ({ invoke, checkAuth: async () => 'ok' }),
}));
vi.mock('../../src/orchestrators/run-generate-components-session/helpers/resolve-generate-prompt.js', () => ({
  resolveGeneratePrompt: async () => ({}),
}));
vi.mock('../../src/orchestrators/run-generate-components-session/helpers/component-source-revision.js', () => ({
  openSourceRevisions: () => ({ revision: () => 'unchanged source', close: () => {} }),
}));
vi.mock('../../src/agents/prompts/build-prompt.js', () => ({
  buildPrompt: async () => 'Generate a component',
}));

const conversation = { agent: 'claude' as const, id: '00000000-0000-4000-8000-000000000002' };
const reply = (...lines: object[]): AgentRunResult => ({
  exitCode: 0,
  stdout: lines.map((line) => JSON.stringify(line)).join('\n'),
  stderr: '',
  timedOut: false,
  conversation,
});
const prop = (name: string, values?: string[]) => ({
  tool: 'classify_prop',
  prop: name,
  cdf_type: 'string',
  cdf_category: 'design',
  ...(values ? { values } : {}),
});
const icons = ['check', 'info'];

let db: DatabaseSync;
let sessionId: string;
let ids: Map<string, string>;
let calls: InvokeAgentOptions[];
let events: GenerateComponentsProgress[];

function forward(parent: string, parentProp: string, child: string, childProp: string): void {
  db.prepare(
    `INSERT INTO prop_forwards (session_id, parent_id, parent_prop, child_id, child_prop, strength)
     VALUES (?, ?, ?, ?, ?, 'inferred')`,
  ).run(sessionId, ids.get(parent)!, parentProp, ids.get(child)!, childProp);
}

function agent(replies: Record<string, AgentRunResult>): void {
  invoke.mockImplementation(async (options) => {
    calls.push(options);
    return replies[options.purpose!] ?? { exitCode: 1, stdout: '', stderr: 'no reply', timedOut: false };
  });
}

const run = (accepted = [...ids.values()], extra: object = {}) =>
  runGenerateComponentsSession({
    sessionId,
    acceptedIds: accepted,
    agent: 'claude',
    promptOverrides: [],
    onProgress: (event) => events.push(event),
    ...extra,
  });

const purposes = () => calls.map((call) => call.purpose);
const warnings = () =>
  db
    .prepare("SELECT component_id, reason FROM component_signals WHERE category = 'forward' ORDER BY reason")
    .all() as Array<{ component_id: string; reason: string }>;
const mismatchEvents = () =>
  events.flatMap((event) => (event.kind === 'component:forward-mismatch' ? [`${event.state} ${event.message}`] : []));

beforeEach(() => {
  db = sessionDb.openPipelineDb(':memory:');
  vi.spyOn(sessionDb, 'openPipelineDb').mockReturnValue(db);
  vi.spyOn(db, 'close').mockImplementation(() => {});
  sessionId = sessionDb.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  sessionDb.storeRawComponents(
    db,
    sessionId,
    [
      { name: 'Alert', props: ['iconName', 'tone'] },
      { name: 'Icon', props: ['name', 'tone'] },
    ].map(({ name, props }) => ({
      name,
      source: `src/${name}.tsx`,
      framework: 'react' as const,
      props: props.map((propName) => ({ name: propName, type: 'string', required: false })),
      slots: [],
    })),
  );
  ids = new Map(sessionDb.loadRawComponents(db, sessionId).map((c) => [c.name, c.component_id]));
  sessionDb.applyScopeDecisions(db, sessionId, { accepted: [...ids.values()], rejected: [] });
  calls = [];
  events = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  invoke.mockReset();
  db.close();
});

describe('forwarded prop mismatch check', () => {
  it('makes no extra call when no forwards are stored', async () => {
    agent({ 'generate Alert': reply(prop('iconName')), 'generate Icon': reply(prop('name', icons)) });
    await run();
    expect(purposes().sort()).toEqual(['generate Alert', 'generate Icon']);
    expect(mismatchEvents()).toEqual([]);
  });

  it('does not rerun a parent whose forwarded prop agrees with the child', async () => {
    forward('Alert', 'iconName', 'Icon', 'name');
    agent({ 'generate Alert': reply(prop('iconName', ['check'])), 'generate Icon': reply(prop('name', icons)) });
    await run();
    expect(purposes().sort()).toEqual(['generate Alert', 'generate Icon']);
    expect(warnings()).toEqual([]);
  });

  it('reruns the parent once in its conversation and adds no warning when the rerun agrees', async () => {
    forward('Alert', 'iconName', 'Icon', 'name');
    agent({
      'generate Alert': reply(prop('iconName')),
      'generate Icon': reply(prop('name', icons)),
      'recheck Alert': reply(prop('iconName', icons)),
    });
    const { results } = await run();
    expect(purposes().filter((purpose) => purpose?.includes('Alert'))).toEqual(['generate Alert', 'recheck Alert']);
    const recheck = calls.find((call) => call.purpose === 'recheck Alert')!;
    expect(recheck.conversation).toEqual(conversation);
    const lines = recheck.prompt.split('\n');
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: ids.get('Icon'), findings: true });
    expect(lines).toContain('- Alert.iconName → Icon.name: string vs string [check, info]');
    expect(results.map((result) => result.failed)).toEqual([false, false]);
    expect(warnings()).toEqual([]);
    expect(mismatchEvents()).toEqual(['rerun Alert.iconName → Icon.name: string vs string [check, info]']);
    expect(events.filter((event) => event.kind === 'component:completed')).toHaveLength(2);
  });

  it('adds one warning naming both props when the rerun still disagrees', async () => {
    forward('Alert', 'iconName', 'Icon', 'name');
    agent({
      'generate Alert': reply(prop('iconName')),
      'generate Icon': reply(prop('name', icons)),
      'recheck Alert': reply(prop('iconName')),
    });
    await run();
    expect(purposes().filter((purpose) => purpose === 'recheck Alert')).toHaveLength(1);
    expect(warnings()).toEqual([
      { component_id: ids.get('Alert'), reason: 'Alert.iconName → Icon.name: string vs string [check, info]' },
    ]);
    expect(mismatchEvents()).toContain('warning Alert.iconName → Icon.name: string vs string [check, info]');
  });

  it('sends every mismatched forward of a parent in one rerun', async () => {
    forward('Alert', 'iconName', 'Icon', 'name');
    forward('Alert', 'tone', 'Icon', 'tone');
    agent({
      'generate Alert': reply(prop('iconName'), prop('tone')),
      'generate Icon': reply(prop('name', icons), prop('tone', ['info'])),
      'recheck Alert': reply(prop('iconName', icons), prop('tone', ['info'])),
    });
    await run();
    const rechecks = calls.filter((call) => call.purpose === 'recheck Alert');
    expect(rechecks).toHaveLength(1);
    expect(rechecks[0]!.prompt).toContain('- Alert.iconName → Icon.name');
    expect(rechecks[0]!.prompt).toContain('- Alert.tone → Icon.tone');
    expect(warnings()).toEqual([]);
  });

  it('skips a forward to a child outside the run', async () => {
    forward('Alert', 'iconName', 'Icon', 'name');
    agent({ 'generate Alert': reply(prop('iconName')) });
    await run([ids.get('Alert')!]);
    expect(purposes()).toEqual(['generate Alert']);
    expect(warnings()).toEqual([]);
  });

  it('skips a forward when either prop is unattached', async () => {
    forward('Alert', 'iconName', 'Icon', 'name');
    forward('Alert', 'tone', 'Icon', 'tone');
    agent({
      'generate Alert': reply(prop('iconName'), { tool: 'exclude_prop', prop: 'tone', reason: 'internal' }),
      'generate Icon': reply({ tool: 'exclude_prop', prop: 'name', reason: 'internal' }, prop('tone', ['info'])),
    });
    await run();
    expect(purposes().sort()).toEqual(['generate Alert', 'generate Icon']);
  });

  it('appends the message to a fresh call when the first answer has no conversation', async () => {
    forward('Alert', 'iconName', 'Icon', 'name');
    const { conversation: _none, ...fresh } = reply(prop('iconName'));
    agent({ 'generate Alert': fresh, 'generate Icon': reply(prop('name', icons)) });
    await run();
    const alert = calls.filter((call) => call.purpose === 'generate Alert');
    expect(alert).toHaveLength(2);
    expect(alert[1]!.conversation).toBeUndefined();
    expect(alert[1]!.prompt.startsWith('Generate a component\n\n')).toBe(true);
    expect(alert[1]!.prompt).toContain('- Alert.iconName → Icon.name');
  });

  it('keeps the first answer when the rerun fails', async () => {
    forward('Alert', 'iconName', 'Icon', 'name');
    agent({
      'generate Alert': reply(prop('iconName')),
      'generate Icon': reply(prop('name', icons)),
      'recheck Alert': { ...reply(), stdout: 'no tool calls' },
    });
    const { results } = await run();
    expect(purposes().filter((purpose) => purpose?.includes('Alert'))).toEqual([
      'generate Alert',
      'recheck Alert',
      'generate Alert (attempt 2)',
    ]);
    expect(results[0]).toMatchObject({ componentName: 'Alert', failed: false });
    expect(db.prepare('SELECT status FROM raw_components WHERE component_id = ?').get(ids.get('Alert')!)).toEqual({
      status: 'generated',
    });
    expect(warnings()).toHaveLength(1);
    expect(
      db
        .prepare('SELECT attempt, status, reply_text FROM agent_calls WHERE subject_id = ? ORDER BY attempt')
        .all(ids.get('Alert')!),
    ).toEqual([{ attempt: 1, status: 'accepted', reply_text: JSON.stringify(prop('iconName')) }]);
  });

  it('clears a warning from an earlier run when the parent is generated without its child', async () => {
    forward('Alert', 'iconName', 'Icon', 'name');
    agent({
      'generate Alert': reply(prop('iconName')),
      'generate Icon': reply(prop('name', icons)),
      'recheck Alert': reply(prop('iconName')),
    });
    await run();
    expect(warnings()).toHaveLength(1);
    calls = [];
    agent({ 'generate Alert': reply(prop('iconName', icons)) });
    await run([ids.get('Alert')!]);
    expect(purposes()).toEqual(['generate Alert']);
    expect(warnings()).toEqual([]);
  });

  it('replaces only forward warnings and keeps other signals', async () => {
    forward('Alert', 'iconName', 'Icon', 'name');
    db.prepare(
      `INSERT INTO component_signals (session_id, component_id, signal_id, category, reason, certainty)
       VALUES (?, ?, 'kept', 'review', 'keep me', 'unknown')`,
    ).run(sessionId, ids.get('Alert')!);
    agent({
      'generate Alert': reply(prop('iconName')),
      'generate Icon': reply(prop('name', icons)),
      'recheck Alert': reply(prop('iconName')),
    });
    await run();
    agent({
      'generate Alert': reply(prop('iconName')),
      'generate Icon': reply(prop('name', icons)),
      'recheck Alert': reply(prop('iconName', icons)),
    });
    await run();
    expect(warnings()).toEqual([]);
    expect(
      db
        .prepare("SELECT reason FROM component_signals WHERE category = 'review' AND component_id = ?")
        .all(ids.get('Alert')!),
    ).toEqual([{ reason: 'keep me' }]);
  });

  it('reruns a held parent with a fresh call and releases it when the rerun agrees', async () => {
    forward('Alert', 'iconName', 'Icon', 'name');
    let alertCalls = 0;
    invoke.mockImplementation(async (options) => {
      calls.push(options);
      if (options.purpose?.startsWith('generate Icon')) return reply(prop('name', icons));
      alertCalls++;
      return alertCalls <= 2 ? reply(prop('iconName'), prop('missing')) : reply(prop('iconName', icons));
    });
    const { results } = await run();
    const alert = calls.filter((call) => call.purpose?.includes('Alert'));
    expect(alert.map((call) => call.purpose)).toEqual([
      'generate Alert',
      'generate Alert (attempt 2)',
      'generate Alert',
    ]);
    expect(alert[2]!.conversation).toBeUndefined();
    expect(alert[2]!.prompt).toContain('- Alert.iconName → Icon.name: string vs string [check, info]');
    expect(results[0]).toMatchObject({ componentName: 'Alert', failed: false });
    expect(results[0]!.reviewRequired).toBeUndefined();
    expect(db.prepare('SELECT status FROM raw_components WHERE component_id = ?').get(ids.get('Alert')!)).toEqual({
      status: 'generated',
    });
    expect(
      db
        .prepare("SELECT count(*) AS holds FROM component_signals WHERE category = 'hold' AND component_id = ?")
        .get(ids.get('Alert')!),
    ).toEqual({ holds: 0 });
    expect(events.some((event) => event.kind === 'component:review-cleared' && event.name === 'Alert')).toBe(true);
    expect(warnings()).toEqual([]);
  });

  it('never keeps a rerun reply for quick resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eds-forward-replies-'));
    const file = join(dir, 'agent-replies.sqlite');
    const fromPrompt = { trace: { tool_calls: [] } as never };
    forward('Alert', 'iconName', 'Icon', 'name');
    agent({
      'generate Alert': { ...reply(prop('iconName')), ...fromPrompt },
      'generate Icon': { ...reply(prop('name', icons)), ...fromPrompt },
      'recheck Alert': { ...reply(prop('iconName', icons)), ...fromPrompt },
    });
    try {
      await run(undefined, { agentReplies: { file, projectPath: '/work/site' } });
      const store = new DatabaseSync(file, { readOnly: true });
      const kept = store.prepare('SELECT reply_text FROM agent_replies ORDER BY reply_text').all() as Array<{
        reply_text: string;
      }>;
      store.close();
      expect(kept.map((row) => row.reply_text).sort()).toEqual(
        [JSON.stringify(prop('iconName')), JSON.stringify(prop('name', icons))].sort(),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('decisionsAgree', () => {
  const string = (values?: string[]) => ({ $type: 'string' as const, $category: 'design' as const, $values: values });
  const token = (kind?: string) => ({ $type: 'token' as const, $category: 'design' as const, '$token.kind': kind });

  it('compares the type, the token kind and the allowed values the child accepts', () => {
    expect(decisionsAgree(string(), string())).toBe(true);
    expect(decisionsAgree(string(['a']), string())).toBe(true);
    expect(decisionsAgree(string(['a']), string(['a', 'b']))).toBe(true);
    expect(decisionsAgree(string(['a', 'c']), string(['a', 'b']))).toBe(false);
    expect(decisionsAgree(string(), string(['a']))).toBe(false);
    expect(decisionsAgree(string(), token('color'))).toBe(false);
    expect(decisionsAgree(token('color'), token('color'))).toBe(true);
    expect(decisionsAgree(token('color'), token('spacing'))).toBe(false);
    expect(decisionsAgree(token(), token('color'))).toBe(true);
  });

  it('compares the item type of arrays and the fields of records', () => {
    const array = (items: object) =>
      ({ $type: 'array' as const, $category: 'content' as const, $items: items }) as never;
    const record = (fields: object) =>
      ({ $type: 'record' as const, $category: 'content' as const, $fields: fields }) as never;
    expect(decisionsAgree(array({ $type: 'string' }), array({ $type: 'string' }))).toBe(true);
    expect(decisionsAgree(array({ $type: 'string' }), array({ $type: 'number' }))).toBe(false);
    expect(decisionsAgree(record({ a: { $type: 'string' } }), record({ a: { $type: 'string' } }))).toBe(true);
    expect(decisionsAgree(record({ a: { $type: 'string' } }), record({ a: { $type: 'number' } }))).toBe(false);
    expect(decisionsAgree(record({ a: { $type: 'string' } }), record({ b: { $type: 'string' } }))).toBe(false);
  });
});
