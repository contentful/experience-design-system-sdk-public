import type { DatabaseSync } from 'node:sqlite';
import type { RepresentationPlan } from '@contentful/experience-design-system-types';
import { isRemoteComponentId, remoteSysId, remoteSysIdSql } from './components.js';
import { exportKeySql } from './remote-bindings.js';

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
  COALESCE(${exportKeySql('c')}, ${remoteSysIdSql('l.child_id')}) AS child_name
FROM component_links l
JOIN components p ON p.session_id = l.session_id AND p.component_id = l.parent_id AND p.origin = 'local'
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

export function remoteComponentReferences(
  db: DatabaseSync,
  sessionId: string,
): Array<readonly [name: string, componentId: string]> {
  const rows = db
    .prepare('SELECT component_id, name FROM remote_components WHERE session_id = ? ORDER BY position')
    .all(sessionId) as Array<{ component_id: string; name: string }>;
  return rows.flatMap((row) => [
    [row.name, row.component_id] as const,
    [remoteSysId(row.component_id), row.component_id] as const,
  ]);
}

export function componentLinkPairs(db: DatabaseSync, sessionId: string): Array<[parent: string, child: string]> {
  const rows = db
    .prepare('SELECT DISTINCT parent_id, child_id FROM component_links WHERE session_id = ?')
    .all(sessionId) as Array<{ parent_id: string; child_id: string }>;
  return rows.map((row) => [row.parent_id, row.child_id]);
}

export function sessionComponentReferences(db: DatabaseSync, sessionId: string): Map<string, string[]> {
  const local = db
    .prepare(
      `SELECT name, component_id FROM (
         SELECT name, component_id, rowid AS position, 0 AS bound FROM raw_components WHERE session_id = ?
         UNION ALL
         SELECT key, component_id, position, 1 FROM (
           SELECT ${exportKeySql('c')} AS key, c.name, c.component_id, c.rowid AS position
           FROM raw_components c WHERE c.session_id = ?
         ) WHERE key <> name
       ) ORDER BY bound, position`,
    )
    .all(sessionId, sessionId) as Array<{ name: string; component_id: string }>;
  return componentReferences(
    local.map((row) => [row.name, row.component_id]),
    remoteComponentReferences(db, sessionId),
  );
}

export function sessionSlotTargetNames(db: DatabaseSync, sessionId: string): Set<string> {
  const rows = db
    .prepare(
      `SELECT ${exportKeySql('c')} AS name FROM raw_components c
       WHERE c.session_id = ? AND c.status IN ('extracted', 'accepted', 'generated')
       UNION SELECT ${remoteSysIdSql('component_id')} FROM components WHERE session_id = ? AND origin = 'remote'`,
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

export function replaceModelLinks(
  db: DatabaseSync,
  sessionId: string,
  ownerId: string,
  plans: Iterable<Pick<RepresentationPlan, 'models' | 'attachment'>>,
): void {
  db.prepare(
    `WITH RECURSIVE owned(id) AS (
       SELECT child_id FROM component_links WHERE session_id = :session AND parent_id = :owner AND kind = 'model'
       UNION SELECT l.child_id FROM component_links l JOIN owned o ON l.parent_id = o.id
       WHERE l.session_id = :session AND l.kind = 'model')
     DELETE FROM components WHERE session_id = :session AND component_id IN (SELECT id FROM owned)`,
  ).run({ session: sessionId, owner: ownerId });
  const ensure = db.prepare('INSERT OR IGNORE INTO components (session_id, component_id) VALUES (?, ?)');
  const link = db.prepare(
    `INSERT OR IGNORE INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by)
     VALUES (?, ?, 'model', ?, ?, 'generate')`,
  );
  for (const { models, attachment } of plans) {
    const ids = new Map(models.map((model) => [model.key, model.originalKey]));
    const linkTo = (parentId: string, slot: string, keys: readonly string[] = []) => {
      for (const key of keys) {
        const childId = ids.get(key);
        if (childId) link.run(sessionId, parentId, slot, childId);
      }
    };
    for (const model of models) ensure.run(sessionId, model.originalKey);
    if (attachment) linkTo(ownerId, attachment.slot, attachment.definition.$allowedComponents);
    for (const model of models)
      for (const [slot, definition] of Object.entries(model.entry.$slots ?? {}))
        linkTo(model.originalKey, slot, definition.$allowedComponents);
  }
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
