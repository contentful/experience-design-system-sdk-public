import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MODELS } from '../../src/agents/constants/models.js';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import { agentCallKey, agentCallRecorder } from '../../src/persistence/src/session/repositories/agent-calls.js';
import { replaceRemoteEntities } from '../../src/persistence/src/session/repositories/remote-entities.js';
import { spaceWithComponents } from '../helpers/space-entities.js';
import { acceptReply, runAgentCall, type AgentReplyCheck } from '../../src/agents/services/run-agent-call.js';
import type { AgentRunResult } from '../../src/agents/types/agent-run.js';
import type { Skill } from '../../src/agents/types/prompts.js';

const reply = (stdout: string, exitCode = 0): AgentRunResult => ({ exitCode, stdout, stderr: '', timedOut: false });

const open = () => {
  const db = session.openPipelineDb(':memory:');
  const { sessionId } = session.getOrCreateSession(db, undefined, undefined, { command: 'generate components' });
  return { db, sessionId };
};

const rows = (db: DatabaseSync, sessionId: string) =>
  db
    .prepare(
      'SELECT agent, subject_id, attempt, status, reply_text, cache_key, component_id FROM agent_calls WHERE session_id = ? ORDER BY agent, subject_id, attempt',
    )
    .all(sessionId)
    .map((row) => ({ ...row }));

const call = (
  db: DatabaseSync,
  sessionId: string,
  agent: Skill,
  subjectId: string,
  replies: AgentRunResult[],
  validate: (parsed: string) => AgentReplyCheck<string> = acceptReply,
) =>
  runAgentCall({
    subjectId,
    prompt: `${agent} task`,
    maxAttempts: replies.length,
    invoke: async () => replies.shift()!,
    parse: (stdout) => stdout,
    validate,
    retryPrompt: (feedback) => `${agent} task\n${feedback}`,
    record: agentCallRecorder(db, { sessionId, agent, runtime: 'claude', model: 'm1' }),
  });

describe('agent calls', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('writes one row per attempt under its subject, and the final attempt is the highest', async () => {
    const { db, sessionId } = open();
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['card']));
    const needsDone = (parsed: string): AgentReplyCheck<string> =>
      parsed === 'done' ? { ok: true, value: parsed } : { ok: false, feedback: 'finish' };

    await call(db, sessionId, 'components', 'remote:card', [reply('', 1), reply('draft'), reply('done')], needsDone);

    const written = rows(db, sessionId);
    expect(
      written.map(({ subject_id, attempt, status, reply_text }) => [subject_id, attempt, status, reply_text]),
    ).toEqual([
      ['remote:card', 1, 'failed', ''],
      ['remote:card', 2, 'rejected', 'draft'],
      ['remote:card', 3, 'accepted', 'done'],
    ]);
    expect(new Set(written.map((row) => row.cache_key)).size).toBe(1);
    const final = db
      .prepare(
        'SELECT attempt, status FROM agent_calls WHERE session_id = ? AND agent = ? AND subject_id = ? ORDER BY attempt DESC LIMIT 1',
      )
      .get(sessionId, 'components', 'remote:card');
    expect({ ...final }).toEqual({ attempt: 3, status: 'accepted' });
  });

  it('keeps the tokens and map tokens calls apart although both use the tokens subject', async () => {
    const { db, sessionId } = open();

    await call(db, sessionId, 'tokens', 'tokens', [reply('set tokens')]);
    await call(db, sessionId, 'map-tokens', 'tokens', [reply('map props')]);
    await call(db, sessionId, 'select', 'selection', [reply('accept all')]);

    expect(
      rows(db, sessionId).map(({ agent, subject_id, reply_text, component_id }) => [
        agent,
        subject_id,
        reply_text,
        component_id,
      ]),
    ).toEqual([
      ['map-tokens', 'tokens', 'map props', null],
      ['select', 'selection', 'accept all', null],
      ['tokens', 'tokens', 'set tokens', null],
    ]);
  });

  it('replaces the earlier rows of a subject when the call runs again', async () => {
    const { db, sessionId } = open();

    await call(db, sessionId, 'tokens', 'tokens', [reply('', 1), reply('first')]);
    await call(db, sessionId, 'tokens', 'tokens', [reply('second')]);

    expect(rows(db, sessionId).map(({ attempt, reply_text }) => [attempt, reply_text])).toEqual([[1, 'second']]);
  });

  it('ties a component subject to its component and drops its rows with it', async () => {
    const { db, sessionId } = open();
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['card']));

    await expect(call(db, sessionId, 'components', 'missing', [reply('x')])).rejects.toThrow(/FOREIGN KEY/);
    await call(db, sessionId, 'components', 'remote:card', [reply('x')]);
    expect(rows(db, sessionId).map((row) => row.component_id)).toEqual(['remote:card']);

    replaceRemoteEntities(db, sessionId, spaceWithComponents([]));
    expect(rows(db, sessionId)).toEqual([]);
  });

  it('derives a stable cache key that changes with the prompt, model, runtime or agent', () => {
    const scope = { agent: 'components' as const, runtime: 'claude' as const, model: 'm1' };
    const key = agentCallKey(scope, 's', 'prompt');

    expect(agentCallKey({ ...scope }, 's', 'prompt')).toBe(key);
    expect(agentCallKey(scope, 's', 'prompt 2')).not.toBe(key);
    expect(agentCallKey({ ...scope, model: 'm2' }, 's', 'prompt')).not.toBe(key);
    expect(agentCallKey({ ...scope, model: undefined }, 's', 'prompt')).not.toBe(key);
    expect(agentCallKey({ ...scope, runtime: 'codex' }, 's', 'prompt')).not.toBe(key);
    expect(agentCallKey({ ...scope, agent: 'select' }, 's', 'prompt')).not.toBe(key);
  });

  it('gives each subject and source revision of one shared prompt its own key', () => {
    const scope = { agent: 'components' as const, runtime: 'claude' as const, model: 'm1', sourceRevision: 'r1' };
    const key = agentCallKey(scope, 'card', 'shared prompt');

    expect(agentCallKey({ ...scope }, 'card', 'shared prompt')).toBe(key);
    expect(agentCallKey(scope, 'button', 'shared prompt')).not.toBe(key);
    expect(agentCallKey({ ...scope, sourceRevision: 'r2' }, 'card', 'shared prompt')).not.toBe(key);
    expect(agentCallKey({ ...scope, sourceRevision: undefined }, 'card', 'shared prompt')).not.toBe(key);
  });
  it('keeps the earlier rows when the first insert of a rerun fails', async () => {
    const { db, sessionId } = open();
    await call(db, sessionId, 'tokens', 'tokens', [reply('first')]);
    db.exec("CREATE TEMP TRIGGER refuse BEFORE INSERT ON agent_calls BEGIN SELECT RAISE(ABORT, 'refused'); END");

    await expect(call(db, sessionId, 'tokens', 'tokens', [reply('second')])).rejects.toThrow('refused');

    expect(rows(db, sessionId).map(({ attempt, reply_text }) => [attempt, reply_text])).toEqual([[1, 'first']]);
  });

  it('keys on the model that runs, not the model the caller passed', () => {
    vi.stubEnv('EDS_BEDROCK', '');
    vi.stubEnv('EDS_AGENT_MODEL_CODEX', '');
    vi.stubEnv('EDS_AGENT_MODEL_CLAUDE', '');
    const scope = { agent: 'components' as const, runtime: 'codex' as const, model: undefined };
    const key = agentCallKey(scope, 's', 'prompt');

    expect(agentCallKey({ ...scope }, 's', 'prompt')).toBe(key);
    expect(agentCallKey({ ...scope, runtime: 'claude', model: DEFAULT_MODELS.claude }, 's', 'prompt')).toBe(
      agentCallKey({ ...scope, runtime: 'claude' }, 's', 'prompt'),
    );
    expect(agentCallKey({ ...scope, bedrock: true }, 's', 'prompt')).not.toBe(key);
    expect(agentCallKey({ ...scope, bedrock: false }, 's', 'prompt')).toBe(key);

    vi.stubEnv('EDS_BEDROCK', '1');
    expect(agentCallKey(scope, 's', 'prompt')).toBe(agentCallKey({ ...scope, bedrock: true }, 's', 'prompt'));

    vi.stubEnv('EDS_BEDROCK', '');
    vi.stubEnv('EDS_AGENT_MODEL_CODEX', 'override-1');
    const overridden = agentCallKey(scope, 's', 'prompt');
    expect(overridden).not.toBe(key);
    expect(agentCallKey(scope, 's', 'prompt')).toBe(overridden);
    vi.stubEnv('EDS_AGENT_MODEL_CODEX', 'override-2');
    expect(agentCallKey(scope, 's', 'prompt')).not.toBe(overridden);
  });

  it('adds the reused column to a database made before it existed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-calls-'));
    const file = join(dir, 'pipeline.db');
    const old = new DatabaseSync(file);
    old.exec(
      `CREATE TABLE agent_calls (session_id TEXT NOT NULL, agent TEXT NOT NULL, subject_id TEXT NOT NULL, attempt INTEGER NOT NULL,
       status TEXT NOT NULL, cache_key TEXT NOT NULL, duration_ms INTEGER NOT NULL, created_at TEXT NOT NULL, reply_text TEXT NOT NULL,
       PRIMARY KEY (session_id, agent, subject_id, attempt))`,
    );
    old.close();

    const db = session.openPipelineDb(file);
    const columns = (db.prepare('PRAGMA table_info(agent_calls)').all() as Array<{ name: string }>).map((c) => c.name);
    db.close();
    rmSync(dir, { recursive: true, force: true });

    expect(columns).toContain('reused');
  });
});
