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
}

export function preparePropForwards(
  components: readonly Pick<RawComponentDefinition, 'name' | 'source' | 'props'>[],
  reads: readonly ComponentFactsRead[],
): PreparedPropForwards {
  const ids = components.map((component) => deriveComponentId(component.name, component.source));
  const props = components.map((component) => new Set(component.props.map((prop) => prop.name)));
  const observations = reads.map((read) => (read.status === 'available' ? read.facts?.sourceObservations : undefined));
  const byDeclaration = new Map<string, number[]>();
  observations.forEach((observation, index) => {
    const declarationId = observation?.componentDeclarationId;
    if (!declarationId) return;
    const indexes = byDeclaration.get(declarationId);
    if (indexes) indexes.push(index);
    else byDeclaration.set(declarationId, [index]);
  });
  const prepared: PreparedPropForwards = { rows: [], unresolved: 0 };
  observations.forEach((observation, parent) => {
    for (const witness of observation?.inputOutput?.witnesses ?? []) {
      const destination = witness.destination;
      if (witness.kind !== 'receiver-input' || witness.strength === 'unknown' || destination?.kind === 'intrinsic')
        continue;
      const children = props[parent]!.has(witness.inputName)
        ? (byDeclaration.get(destination?.declarationId ?? '') ?? []).filter((child) =>
            props[child]!.has(destination!.inputName),
          )
        : [];
      if (!children.length) prepared.unresolved++;
      for (const child of children)
        prepared.rows.push({
          parentId: ids[parent]!,
          parentProp: witness.inputName,
          childId: ids[child]!,
          childProp: destination!.inputName,
          strength: witness.strength,
        });
    }
  });
  return prepared;
}

export function writePropForwards(db: DatabaseSync, sessionId: string, rows: readonly PropForward[]): void {
  if (!rows.length) return;
  const insert = db.prepare(
    `INSERT INTO prop_forwards (session_id, parent_id, parent_prop, child_id, child_prop, strength)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT DO UPDATE SET strength = excluded.strength WHERE excluded.strength = 'exact'`,
  );
  for (const row of rows) insert.run(sessionId, row.parentId, row.parentProp, row.childId, row.childProp, row.strength);
}
