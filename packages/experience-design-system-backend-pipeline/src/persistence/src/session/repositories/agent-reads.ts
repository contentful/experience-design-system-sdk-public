import { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './shared/with-transaction.js';

export const AGENT_READS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS agent_reads (
  read_id     INTEGER PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  call_id     TEXT,
  op          TEXT NOT NULL,
  args_json   TEXT NOT NULL,
  bytes       INTEGER NOT NULL,
  ms          REAL NOT NULL
);
`;

export interface AgentRead {
  sessionId: string;
  callId: string | null;
  op: string;
  args: unknown;
  bytes: number;
  ms: number;
}

export function recordAgentReads(dbPath: string, reads: readonly AgentRead[]): void {
  if (!reads.length) return;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const insert = db.prepare(
      'INSERT INTO agent_reads (session_id, call_id, op, args_json, bytes, ms) VALUES (?, ?, ?, ?, ?, ?)',
    );
    withTransaction(db, () => {
      for (const read of reads)
        insert.run(read.sessionId, read.callId, read.op, JSON.stringify(read.args), read.bytes, read.ms);
    });
  } finally {
    db.close();
  }
}
