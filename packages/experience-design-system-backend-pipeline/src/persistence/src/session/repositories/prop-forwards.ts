import type { DatabaseSync } from 'node:sqlite';
import type { RawComponentDefinition } from '../../../../steps/extraction/src/types/component.js';
import type { ComponentFactsRead } from './component-facts-validation.js';
import { deriveComponentId } from '../helpers/components/derive-component-id.js';

export const PROP_FORWARDS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS prop_forwards (
  session_id   TEXT NOT NULL,
  parent_id    TEXT NOT NULL,
  parent_prop  TEXT NOT NULL,
  child_id     TEXT NOT NULL,
  child_prop   TEXT NOT NULL,
  strength     TEXT NOT NULL CHECK (strength IN ('exact', 'inferred')),
  PRIMARY KEY (session_id, parent_id, parent_prop, child_id, child_prop),
  FOREIGN KEY (session_id, parent_id, parent_prop) REFERENCES raw_props(session_id, component_id, name) ON DELETE CASCADE,
  FOREIGN KEY (session_id, child_id, child_prop) REFERENCES raw_props(session_id, component_id, name) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_prop_forwards_child ON prop_forwards(session_id, child_id, child_prop);
`;

export interface PropForward {
  parentId: string;
  parentProp: string;
  childId: string;
  childProp: string;
  strength: 'exact' | 'inferred';
}

export interface PreparedPropForwards {
  rows: PropForward[];
  unresolved: number;
  transformed: number;
}

export function preparePropForwards(
  components: readonly Pick<RawComponentDefinition, 'name' | 'source' | 'props' | 'slots'>[],
  reads: readonly ComponentFactsRead[],
): PreparedPropForwards {
  const ids = components.map((component) => deriveComponentId(component.name, component.source));
  const props = components.map((component) => new Set(component.props.map((prop) => prop.name)));
  const slots = components.map((component) => new Set(component.slots.map((slot) => slot.name)));
  const observations = reads.map((read) => (read.status === 'available' ? read.facts?.sourceObservations : undefined));
  const byDeclaration = new Map<string, number[]>();
  observations.forEach((observation, index) => {
    const declarationId = observation?.componentDeclarationId;
    if (!declarationId) return;
    const indexes = byDeclaration.get(declarationId);
    if (indexes) indexes.push(index);
    else byDeclaration.set(declarationId, [index]);
  });
  const rows = new Map<string, PropForward>();
  let unresolved = 0;
  let transformed = 0;
  observations.forEach((observation, parent) => {
    for (const witness of observation?.inputOutput?.witnesses ?? []) {
      const destination = witness.destination;
      if (witness.kind !== 'receiver-input' || !destination || destination.kind === 'intrinsic') continue;
      const targets = byDeclaration.get(destination.declarationId ?? '') ?? [];
      if (targets.length && targets.every((child) => slots[child]!.has(destination.inputName))) continue;
      const children =
        witness.inputPath.length === 1 && props[parent]!.has(witness.inputName)
          ? targets.filter((child) => props[child]!.has(destination.inputName))
          : [];
      if (!children.length) {
        if (witness.strength !== 'unknown') unresolved++;
        continue;
      }
      if (witness.transformed) {
        transformed++;
        continue;
      }
      if (witness.strength === 'unknown') continue;
      for (const child of children) {
        const row: PropForward = {
          parentId: ids[parent]!,
          parentProp: witness.inputName,
          childId: ids[child]!,
          childProp: destination.inputName,
          strength: witness.strength,
        };
        const key = JSON.stringify([row.parentId, row.parentProp, row.childId, row.childProp]);
        if (rows.get(key)?.strength !== 'exact') rows.set(key, row);
      }
    }
  });
  return { rows: [...rows.values()], unresolved, transformed };
}

export function writePropForwards(db: DatabaseSync, sessionId: string, rows: readonly PropForward[]): void {
  if (!rows.length) return;
  const insert = db.prepare(
    `INSERT INTO prop_forwards (session_id, parent_id, parent_prop, child_id, child_prop, strength)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) insert.run(sessionId, row.parentId, row.parentProp, row.childId, row.childProp, row.strength);
}

export function loadPropForwards(db: DatabaseSync, sessionId: string): PropForward[] {
  return db
    .prepare(
      `SELECT parent_id AS parentId, parent_prop AS parentProp, child_id AS childId, child_prop AS childProp, strength
       FROM prop_forwards WHERE session_id = ?`,
    )
    .all(sessionId) as unknown as PropForward[];
}
