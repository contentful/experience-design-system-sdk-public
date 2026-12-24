import type { DatabaseSync } from 'node:sqlite';

export const COMPONENTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS components (
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  component_id  TEXT NOT NULL,
  origin        TEXT GENERATED ALWAYS AS (CASE WHEN substr(component_id, 1, 7) = 'remote:' THEN 'remote' ELSE 'local' END) VIRTUAL,
  PRIMARY KEY (session_id, component_id)
) WITHOUT ROWID;
`;

const REMOTE_ID_PREFIX = 'remote:';

export const remoteComponentId = (sysId: string): string => `${REMOTE_ID_PREFIX}${sysId}`;

export const remoteSysId = (componentId: string): string => componentId.slice(REMOTE_ID_PREFIX.length);

export const remoteSysIdSql = (column: string): string => `substr(${column}, ${REMOTE_ID_PREFIX.length + 1})`;

export const isRemoteComponentId = (componentId: string): boolean => componentId.startsWith(REMOTE_ID_PREFIX);

export function prepareComponentInsert(db: DatabaseSync): (sessionId: string, componentId: string) => void {
  const insert = db.prepare('INSERT INTO components (session_id, component_id) VALUES (?, ?)');
  return (sessionId, componentId) => {
    insert.run(sessionId, componentId);
  };
}

export function deleteComponents(db: DatabaseSync, sessionId: string, origin: 'local' | 'remote'): void {
  db.prepare('DELETE FROM components WHERE session_id = ? AND origin = ?').run(sessionId, origin);
}
