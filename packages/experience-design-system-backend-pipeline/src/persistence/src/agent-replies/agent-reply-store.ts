import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveBedrock } from '../../../agents/helpers/bedrock/resolve-bedrock.js';
import { resolveAgentModel } from '../../../agents/helpers/resolution/resolve-agent-model.js';
import type { AgentReplyReuse } from '../../../agents/services/run-agent-call.js';
import type { AgentRunResult } from '../../../agents/types/agent-run.js';
import { agentCallKey, type AgentCallScope } from '../session/repositories/agent-calls.js';
import { applySqlitePragmas } from '../session/repositories/shared/sqlite-pragmas.js';

export interface AgentReplyStoreLocation {
  file: string;
  projectPath: string;
}

export interface AgentReplyStore {
  reuse(scope: AgentCallScope): AgentReplyReuse | undefined;
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_replies (
  project_path TEXT NOT NULL,
  cache_key    TEXT NOT NULL,
  agent        TEXT NOT NULL,
  reply_text   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (project_path, cache_key)
);
`;

function answeredFromPromptAlone(result: AgentRunResult): boolean {
  return result.trace !== undefined && result.trace.tool_calls.length === 0;
}

export function openAgentReplyStore(location: AgentReplyStoreLocation): AgentReplyStore {
  mkdirSync(dirname(location.file), { recursive: true });
  closeSync(openSync(location.file, 'a', 0o600));
  const db = new DatabaseSync(location.file);
  applySqlitePragmas(db);
  db.exec(SCHEMA);
  const find = db.prepare('SELECT reply_text FROM agent_replies WHERE project_path = ? AND cache_key = ?');
  const save = db.prepare(
    `INSERT INTO agent_replies (project_path, cache_key, agent, reply_text, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (project_path, cache_key) DO UPDATE SET
       agent = excluded.agent, reply_text = excluded.reply_text, created_at = excluded.created_at`,
  );
  const drop = db.prepare('DELETE FROM agent_replies WHERE project_path = ? AND cache_key = ?');
  const { projectPath } = location;

  return {
    reuse(scope) {
      if (!resolveAgentModel(scope.runtime, scope.model, resolveBedrock(scope.bedrock))) return undefined;
      return {
        find(prompt) {
          const row = find.get(projectPath, agentCallKey(scope, prompt)) as { reply_text: string } | undefined;
          return row?.reply_text;
        },
        keep(reply) {
          const key = agentCallKey(scope, reply.callPrompt);
          if (!answeredFromPromptAlone(reply.result)) return void drop.run(projectPath, key);
          save.run(projectPath, key, scope.agent, reply.result.stdout, new Date().toISOString());
        },
      };
    },
    close() {
      db.close();
    },
  };
}
