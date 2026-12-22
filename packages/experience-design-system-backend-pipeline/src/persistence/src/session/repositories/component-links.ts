import type { DatabaseSync } from 'node:sqlite';
import { isRemoteComponentId } from './components.js';

export const COMPONENT_LINKS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS component_links (
  session_id  TEXT NOT NULL,
  parent_id   TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('renders', 'slot', 'model', 'wraps', 'forwards')),
  slot_name   TEXT NOT NULL DEFAULT '',
  child_id    TEXT NOT NULL,
  decided_by  TEXT NOT NULL CHECK (decided_by IN ('host', 'generate', 'user')),
  PRIMARY KEY (session_id, parent_id, kind, slot_name, child_id),
  FOREIGN KEY (session_id, parent_id) REFERENCES components(session_id, component_id) ON DELETE CASCADE,
  FOREIGN KEY (session_id, child_id) REFERENCES components(session_id, component_id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_component_links_child ON component_links(session_id, child_id);
`;

export type LinkDecider = 'host' | 'generate' | 'user';

export type ComponentReferences = ReadonlyMap<string, readonly string[]>;

export const SLOT_LINKS_SQL = `
SELECT l.session_id, l.parent_id AS component_id, l.slot_name, l.child_id, l.decided_by,
  COALESCE(c.name, substr(l.child_id, 8)) AS child_name
FROM component_links l
LEFT JOIN raw_components c ON c.session_id = l.session_id AND c.component_id = l.child_id
WHERE l.kind = 'slot'`;

export const SLOT_CHILD_NAMES_SQL = `SELECT DISTINCT session_id, component_id, slot_name, child_name FROM (${SLOT_LINKS_SQL})`;

export function componentReferences(
  local: Iterable<readonly [name: string, componentId: string]>,
  remote: Iterable<readonly [name: string, componentId: string]> = [],
): Map<string, string[]> {
  const references = new Map<string, string[]>();
  const add = (name: string, componentId: string) => {
    const ids = references.get(name);
    if (!ids) references.set(name, [componentId]);
    else if (!ids.includes(componentId)) ids.push(componentId);
  };
  for (const [name, componentId] of local) add(name, componentId);
  const localNames = new Set(references.keys());
  for (const [name, componentId] of remote) if (!localNames.has(name)) add(name, componentId);
  return references;
}

export function sessionComponentReferences(db: DatabaseSync, sessionId: string): Map<string, string[]> {
  const local = db
    .prepare('SELECT name, component_id FROM raw_components WHERE session_id = ? ORDER BY rowid')
    .all(sessionId) as Array<{ name: string; component_id: string }>;
  const remote = db
    .prepare("SELECT component_id FROM components WHERE session_id = ? AND origin = 'remote'")
    .all(sessionId) as Array<{ component_id: string }>;
  return componentReferences(
    local.map((row) => [row.name, row.component_id]),
    remote.map((row) => [row.component_id.slice('remote:'.length), row.component_id]),
  );
}

export function sessionSlotTargetNames(db: DatabaseSync, sessionId: string): Set<string> {
  const rows = db
    .prepare(
      `SELECT name FROM raw_components WHERE session_id = ? AND status IN ('extracted', 'accepted', 'generated')
       UNION SELECT substr(component_id, 8) FROM components WHERE session_id = ? AND origin = 'remote'`,
    )
    .all(sessionId, sessionId) as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

export function prepareSlotLinkWrite(
  db: DatabaseSync,
): (sessionId: string, parentId: string, slotName: string, childId: string, decidedBy: LinkDecider) => void {
  const ensureRemote = db.prepare('INSERT OR IGNORE INTO components (session_id, component_id) VALUES (?, ?)');
  const insert = db.prepare(
    `INSERT OR IGNORE INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by)
     VALUES (?, ?, 'slot', ?, ?, ?)`,
  );
  return (sessionId, parentId, slotName, childId, decidedBy) => {
    if (isRemoteComponentId(childId)) ensureRemote.run(sessionId, childId);
    insert.run(sessionId, parentId, slotName, childId, decidedBy);
  };
}

export function deleteSlotLinks(db: DatabaseSync, sessionId: string, parentId: string, slotName?: string): void {
  if (slotName === undefined)
    db.prepare("DELETE FROM component_links WHERE session_id = ? AND parent_id = ? AND kind = 'slot'").run(
      sessionId,
      parentId,
    );
  else
    db.prepare(
      "DELETE FROM component_links WHERE session_id = ? AND parent_id = ? AND kind = 'slot' AND slot_name = ?",
    ).run(sessionId, parentId, slotName);
}
