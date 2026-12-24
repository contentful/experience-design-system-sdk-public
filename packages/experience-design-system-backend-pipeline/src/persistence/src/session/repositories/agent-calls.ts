import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { resolveBedrock } from '../../../../agents/helpers/bedrock/resolve-bedrock.js';
import { resolveAgentModel } from '../../../../agents/helpers/resolution/resolve-agent-model.js';
import type { AgentCallReply } from '../../../../agents/services/run-agent-call.js';
import type { AgentName } from '../../../../agents/types/agent-name.js';
import type { Skill } from '../../../../agents/types/prompts.js';
import { withTransaction } from './shared/with-transaction.js';

export const AGENT_CALLS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS agent_calls (
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  agent         TEXT NOT NULL,
  subject_id    TEXT NOT NULL,
  attempt       INTEGER NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('accepted', 'rejected', 'failed', 'timed-out')),
  cache_key     TEXT NOT NULL,
  duration_ms   INTEGER NOT NULL,
  created_at    TEXT NOT NULL,
  reply_text    TEXT NOT NULL,
  reused        INTEGER NOT NULL DEFAULT 0 CHECK (reused IN (0, 1)),
  component_id  TEXT GENERATED ALWAYS AS (CASE WHEN agent = 'components' THEN subject_id END) VIRTUAL,
  PRIMARY KEY (session_id, agent, subject_id, attempt),
  FOREIGN KEY (session_id, component_id) REFERENCES components(session_id, component_id) ON DELETE CASCADE
);
`;

export interface AgentCallScope {
  sessionId: string;
  agent: Skill;
  runtime: AgentName;
  model: string | undefined;
  bedrock?: boolean;
  sourceRevision?: string;
}

export function agentCallKey(scope: Omit<AgentCallScope, 'sessionId'>, subjectId: string, prompt: string): string {
  const bedrock = resolveBedrock(scope.bedrock);
  const model = resolveAgentModel(scope.runtime, scope.model, bedrock) ?? null;
  return createHash('sha256')
    .update(
      JSON.stringify([scope.agent, scope.runtime, model, bedrock, prompt, subjectId, scope.sourceRevision ?? null]),
    )
    .digest('hex');
}

export function agentCallRecorder(db: DatabaseSync, scope: AgentCallScope): (reply: AgentCallReply) => void {
  const clear = db.prepare('DELETE FROM agent_calls WHERE session_id = ? AND agent = ? AND subject_id = ?');
  const insert = db.prepare(
    `INSERT INTO agent_calls (session_id, agent, subject_id, attempt, status, cache_key, duration_ms, created_at, reply_text, reused)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const write = (reply: AgentCallReply) =>
    insert.run(
      scope.sessionId,
      scope.agent,
      reply.subjectId,
      reply.attempt,
      reply.status,
      agentCallKey(scope, reply.subjectId, reply.callPrompt),
      reply.durationMs,
      new Date().toISOString(),
      reply.result.stdout,
      reply.reused ? 1 : 0,
    );
  return (reply) => {
    if (reply.attempt > 1) return void write(reply);
    withTransaction(db, () => {
      clear.run(scope.sessionId, scope.agent, reply.subjectId);
      write(reply);
    });
  };
}
