import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './shared/with-transaction.js';

export const COMPONENTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS components (
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  component_id  TEXT NOT NULL,
  origin        TEXT GENERATED ALWAYS AS (CASE WHEN substr(component_id, 1, 7) = 'remote:' THEN 'remote' ELSE 'local' END) VIRTUAL,
  PRIMARY KEY (session_id, component_id)
) WITHOUT ROWID;
`;

export const remoteComponentId = (sysId: string): string => `remote:${sysId}`;

export const isRemoteComponentId = (componentId: string): boolean => componentId.startsWith('remote:');

export function prepareComponentInsert(db: DatabaseSync): (sessionId: string, componentId: string) => void {
  const insert = db.prepare('INSERT INTO components (session_id, component_id) VALUES (?, ?)');
  return (sessionId, componentId) => {
    insert.run(sessionId, componentId);
  };
}

export function deleteComponents(db: DatabaseSync, sessionId: string, origin: 'local' | 'remote'): void {
  db.prepare('DELETE FROM components WHERE session_id = ? AND origin = ?').run(sessionId, origin);
}

export function replaceRemoteComponents(db: DatabaseSync, sessionId: string, sysIds: Iterable<string>): void {
  const ids = JSON.stringify([...new Set(sysIds)].map(remoteComponentId));
  withTransaction(db, () => {
    db.prepare(
      "DELETE FROM components WHERE session_id = ? AND origin = 'remote' AND component_id NOT IN (SELECT value FROM json_each(?))",
    ).run(sessionId, ids);
    db.prepare('INSERT OR IGNORE INTO components (session_id, component_id) SELECT ?, value FROM json_each(?)').run(
      sessionId,
      ids,
    );
  });
}
