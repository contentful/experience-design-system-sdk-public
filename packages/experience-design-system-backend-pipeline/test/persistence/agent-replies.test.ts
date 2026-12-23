import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import { agentCallRecorder, type AgentCallScope } from '../../src/persistence/src/session/repositories/agent-calls.js';
import {
  openAgentReplyStore,
  type AgentReplyStore,
} from '../../src/persistence/src/agent-replies/agent-reply-store.js';
import { runAgentCall, type AgentReplyCheck } from '../../src/agents/services/run-agent-call.js';
import type { AgentRunResult, AgentRunTrace } from '../../src/agents/types/agent-run.js';

const trace = (overrides: Partial<AgentRunTrace> = {}): AgentRunTrace => ({
  requests: [],
  peak_input_tokens: 0,
  tool_calls: [],
  ...overrides,
});

const reply = (stdout: string, overrides: Partial<AgentRunResult> = {}): AgentRunResult => ({
  exitCode: 0,
  stdout,
  stderr: '',
  timedOut: false,
  trace: trace(),
  ...overrides,
});

const requireDone = (parsed: string): AgentReplyCheck<string> =>
  parsed.endsWith('done') ? { ok: true, value: parsed } : { ok: false, feedback: 'finish' };

describe('agent reply store', () => {
  let dir: string;
  const stores: AgentReplyStore[] = [];
  const db = session.openPipelineDb(':memory:');

  const open = (projectPath = '/work/site'): AgentReplyStore => {
    const store = openAgentReplyStore({ file: join(dir, '.contentful', 'agent-replies.sqlite'), projectPath })!;
    stores.push(store);
    return store;
  };

  const ask = async (
    store: AgentReplyStore,
    replies: AgentRunResult[],
    {
      prompt = 'tokens task',
      subjectId = 'tokens',
      ...scope
    }: Partial<AgentCallScope> & { prompt?: string; subjectId?: string } = {},
    validate: (parsed: string) => AgentReplyCheck<string> = requireDone,
  ) => {
    const { sessionId } = session.getOrCreateSession(db, undefined, undefined, { command: 'generate tokens' });
    const callScope: AgentCallScope = { sessionId, agent: 'tokens', runtime: 'claude', model: 'm1', ...scope };
    const invoke = vi.fn(async () => replies.shift()!);
    const outcome = await runAgentCall({
      subjectId,
      prompt,
      maxAttempts: 1,
      invoke,
      parse: (stdout) => stdout,
      validate,
      record: agentCallRecorder(db, callScope),
      reuse: store.reuse(callScope),
    });
    const rows = db
      .prepare('SELECT status, reused, reply_text FROM agent_calls WHERE session_id = ?')
      .all(sessionId)
      .map((row) => ({ ...row }));
    return { outcome, invokes: invoke.mock.calls.length, rows };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-replies-'));
  });

  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('answers the same call from the store, and copies the reply into the session marked reused', async () => {
    const store = open();

    const first = await ask(store, [reply('set done')]);
    const second = await ask(store, []);

    expect(first.invokes).toBe(1);
    expect(second.invokes).toBe(0);
    expect(second.outcome).toMatchObject({ status: 'accepted', value: 'set done', reused: true });
    expect(second.rows).toEqual([{ status: 'accepted', reused: 1, reply_text: 'set done' }]);
    expect(first.rows).toEqual([{ status: 'accepted', reused: 0, reply_text: 'set done' }]);
  });

  it('creates the file readable by its owner only, and keeps replies across openings', async () => {
    await ask(open(), [reply('set done')]);
    stores.splice(0).forEach((store) => store.close());

    const file = join(dir, '.contentful', 'agent-replies.sqlite');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await ask(open(), [])).invokes).toBe(0);
  });

  it('asks again when the stored reply fails the current validator, and replaces it', async () => {
    const store = open();
    await ask(store, [reply('draft')], {}, (parsed) => ({ ok: true, value: parsed }));

    const again = await ask(store, [reply('set done')]);
    const third = await ask(store, []);

    expect(again.invokes).toBe(1);
    expect(again.outcome).toMatchObject({ status: 'accepted', reused: false });
    expect(third.outcome).toMatchObject({ value: 'set done', reused: true });
  });

  it('does not share replies between two projects on one base', async () => {
    await ask(open('/work/site'), [reply('set done')]);

    expect((await ask(open('/work/other'), [reply('set done')])).invokes).toBe(1);
  });

  it('misses after a prompt, model, runtime or call kind change', async () => {
    const store = open();
    await ask(store, [reply('set done')]);

    expect((await ask(store, [reply('set done')], { prompt: 'tokens task with a changed skill' })).invokes).toBe(1);
    expect((await ask(store, [reply('set done')], { model: 'm2' })).invokes).toBe(1);
    expect((await ask(store, [reply('set done')], { agent: 'map-tokens' })).invokes).toBe(1);
    expect((await ask(store, [reply('set done')], { runtime: 'codex', model: 'gpt' })).invokes).toBe(1);
  });

  it('keys a shared prompt by subject and source revision', async () => {
    const store = open();
    const card = { subjectId: 'card', sourceRevision: 'r1' };
    await ask(store, [reply('set done')], card);

    expect((await ask(store, [], card)).invokes).toBe(0);
    expect((await ask(store, [reply('set done')], { ...card, subjectId: 'button' })).invokes).toBe(1);
    expect((await ask(store, [reply('set done')], { ...card, sourceRevision: 'r2' })).invokes).toBe(1);
  });

  it('never keeps a reply whose run read anything outside the prompt, or whose run is not traced', async () => {
    const store = open();
    const read = reply('set done', { trace: trace({ tool_calls: [{ name: 'Read', input_chars: 20 }] }) });
    const untraced = reply('set done', { trace: undefined });

    for (const answer of [read, untraced]) expect((await ask(store, [answer])).invokes).toBe(1);
    expect((await ask(store, [reply('set done')])).invokes).toBe(1);
  });

  it('drops the stored reply when the same call is answered again with tool reads', async () => {
    const store = open();
    const acceptAll = (parsed: string): AgentReplyCheck<string> => ({ ok: true, value: parsed });
    const rejectStored = (parsed: string): AgentReplyCheck<string> =>
      parsed === 'set done' ? { ok: false, feedback: 'stale' } : { ok: true, value: parsed };
    await ask(store, [reply('set done')], {}, acceptAll);

    const reads = reply('read done', { trace: trace({ tool_calls: [{ name: 'Grep', input_chars: 9 }] }) });
    expect((await ask(store, [reads], {}, rejectStored)).invokes).toBe(1);

    expect((await ask(store, [reply('set done')], {}, acceptAll)).invokes).toBe(1);
  });

  it('opens nothing when the store file is not a database, so the call runs without reuse', () => {
    const file = join(dir, 'agent-replies.sqlite');
    writeFileSync(file, 'not a database');

    expect(openAgentReplyStore({ file, projectPath: '/work/site' })).toBeUndefined();
  });

  it('ignores the store and its WAL files in git, keeping any existing rules', () => {
    const gitignore = join(dir, '.contentful', '.gitignore');
    open();
    expect(readFileSync(gitignore, 'utf8')).toBe('agent-replies.sqlite*\n');
    open();
    expect(readFileSync(gitignore, 'utf8')).toBe('agent-replies.sqlite*\n');

    writeFileSync(gitignore, 'notes.md');
    open();
    expect(readFileSync(gitignore, 'utf8')).toBe('notes.md\nagent-replies.sqlite*\n');
  });

  it('gives no reuse for a codex call whose model does not resolve', async () => {
    vi.stubEnv('EDS_AGENT_MODEL_CODEX', '');
    const store = open();

    expect(store.reuse({ sessionId: 's', agent: 'tokens', runtime: 'codex', model: undefined })).toBeUndefined();
    expect(store.reuse({ sessionId: 's', agent: 'tokens', runtime: 'codex', model: 'gpt-5' })).toBeDefined();
  });
});
