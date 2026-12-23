import type { DatabaseSync } from 'node:sqlite';
import { countCharacterEdits } from '../../steps/generation/src/helpers/existing-entities/count-character-edits.js';

export type Row = Record<string, unknown>;

const SUGGESTIONS = 5;

const camel = (key: string): string => key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

export function compact(row: Row, omit: readonly string[] = ['session_id', 'component_id', 'position']): Row {
  const result: Row = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined || omit.includes(key)) continue;
    if (key.endsWith('_json') && typeof value === 'string') result[camel(key.slice(0, -5))] = JSON.parse(value);
    else result[camel(key)] = value;
  }
  return result;
}

export const paged = <E>(total: number, nextOffset: number | null, entries: E[]) => ({ total, nextOffset, entries });

export const sqlPage = <E>(total: number, offset: number, entries: E[]) =>
  paged(total, offset + entries.length < total ? offset + entries.length : null, entries);

export function closest(target: string, candidates: ReadonlyArray<{ key: string; label: string }>): string {
  return candidates
    .map((candidate) => ({ ...candidate, edits: countCharacterEdits(target, candidate.key) }))
    .sort((a, b) => a.edits - b.edits || a.key.localeCompare(b.key))
    .slice(0, SUGGESTIONS)
    .map((candidate) => candidate.label)
    .join(', ');
}

export interface ComponentLink {
  kind: string;
  slot_name: string;
  child_id: string;
  bound_to: string | null;
  decided_by: string;
  child_name: string | null;
}

export function componentLinks(db: DatabaseSync, sessionId: string, parentId: string): ComponentLink[] {
  return db
    .prepare(
      `SELECT l.kind, l.slot_name, l.child_id, b.remote_component_id AS bound_to, l.decided_by,
        COALESCE(c.name, r.name) AS child_name
      FROM component_links l
      LEFT JOIN raw_components c ON c.session_id = l.session_id AND c.component_id = l.child_id
      LEFT JOIN remote_components r ON r.session_id = l.session_id AND r.component_id = l.child_id
      LEFT JOIN remote_bindings b ON b.session_id = l.session_id AND b.component_id = l.child_id
      WHERE l.session_id = ? AND l.parent_id = ? ORDER BY l.kind, l.slot_name, l.child_id`,
    )
    .all(sessionId, parentId) as unknown as ComponentLink[];
}

export function allowedValuesByProp(db: DatabaseSync, sessionId: string, componentId: string): Map<string, string[]> {
  const allowed = new Map<string, string[]>();
  for (const value of db
    .prepare(
      'SELECT prop_name, value FROM raw_prop_allowed_values WHERE session_id = ? AND component_id = ? ORDER BY prop_name, position',
    )
    .all(sessionId, componentId) as Array<{ prop_name: string; value: string }>)
    allowed.set(value.prop_name, [...(allowed.get(value.prop_name) ?? []), value.value]);
  return allowed;
}
