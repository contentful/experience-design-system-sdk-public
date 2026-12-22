import type { DatabaseSync } from 'node:sqlite';
import {
  compareComponents,
  type ComparedComponent,
  type PropCategory,
} from '@contentful/experience-design-system-component-comparison';
import { isRemoteComponentId } from '../../persistence/src/session/repositories/components.js';
import {
  overlap,
  words,
} from '../../orchestrators/run-generate-components-session/helpers/recommend-space-candidates.js';
import { countCharacterEdits } from '../../steps/generation/src/helpers/existing-entities/count-character-edits.js';
import { simplifyNameForComparison } from '../../steps/generation/src/helpers/existing-entities/simplify-name-for-comparison.js';

type Row = Record<string, unknown>;

interface RemotePropRow {
  category: PropCategory;
  prop_id: string;
  name: string;
  type: string;
  required: number | null;
  description: string | null;
  default_json: string | null;
  definition_json: string | null;
}

interface RemoteSlotRow {
  slot_id: string;
  name: string;
  required: number;
  validations_json: string;
}

const SIMILAR_IN_ERRORS = 5;

const CHILDREN_SQL = `
SELECT l.slot_name, COALESCE(c.name, r.name, l.child_id) AS child
FROM component_links l
LEFT JOIN raw_components c ON c.session_id = l.session_id AND c.component_id = l.child_id
LEFT JOIN remote_components r ON r.session_id = l.session_id AND r.component_id = l.child_id
WHERE l.session_id = ? AND l.parent_id = ? AND l.kind = 'slot'
ORDER BY l.slot_name, child`;

const TOKENS_FROM = `
FROM (
  SELECT path AS name, type, value, NULL AS token_id FROM raw_tokens WHERE session_id = :session
  UNION ALL
  SELECT name, type, NULL, token_id FROM remote_tokens WHERE session_id = :session
)`;

const parse = (value: unknown): unknown => (typeof value === 'string' ? JSON.parse(value) : undefined);

function present(row: Row): Row {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null && value !== undefined));
}

export class RemoteReader {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sessionId: string,
    private readonly unknownComponent: (id: string) => Error,
  ) {}

  names(offset: number, limit: number): unknown {
    const total = Number(
      (this.db.prepare('SELECT count(*) AS n FROM remote_components WHERE session_id = ?').get(this.sessionId) as Row)
        .n,
    );
    const entries = this.db
      .prepare(
        'SELECT component_id AS id, name FROM remote_components WHERE session_id = ? ORDER BY position LIMIT ? OFFSET ?',
      )
      .all(this.sessionId, limit, offset);
    return { total, offset, nextOffset: offset + entries.length < total ? offset + entries.length : null, entries };
  }

  similar(name: string, limit: number): unknown {
    const target = simplifyNameForComparison(name);
    const targetWords = words(name);
    const rows = this.db
      .prepare('SELECT component_id AS id, name, name_key FROM remote_components WHERE session_id = ?')
      .all(this.sessionId) as Array<{ id: string; name: string; name_key: string }>;
    const entries = rows
      .map((row) => ({
        id: row.id,
        name: row.name,
        edits: countCharacterEdits(target, row.name_key),
        sharedWords: overlap(targetWords, words(row.name)),
      }))
      .sort((a, b) => a.edits - b.edits || b.sharedWords - a.sharedWords || a.name.localeCompare(b.name))
      .slice(0, limit);
    return { name, nameKey: target, entries };
  }

  component(idOrName: string): unknown {
    const id = this.resolve(idOrName);
    const row = this.db
      .prepare('SELECT name, description, version FROM remote_components WHERE session_id = ? AND component_id = ?')
      .get(this.sessionId, id) as Row;
    const { props, slots } = this.remoteRows(id);
    return {
      id,
      ...row,
      props: props.map((prop) =>
        present({
          category: prop.category,
          id: prop.prop_id,
          name: prop.name,
          type: prop.type,
          required: prop.required === null ? null : prop.required === 1,
          description: prop.description,
          default: parse(prop.default_json),
          definition: parse(prop.definition_json),
          allowedValues: prop.allowedValues.length ? prop.allowedValues : undefined,
        }),
      ),
      slots: slots.map((slot) => ({
        id: slot.slot_id,
        name: slot.name,
        required: slot.required === 1,
        validations: parse(slot.validations_json),
        children: slot.children,
      })),
    };
  }

  diff(componentId: string, remoteId: string): unknown {
    if (
      !this.db
        .prepare('SELECT 1 FROM raw_components WHERE session_id = ? AND component_id = ?')
        .get(this.sessionId, componentId)
    )
      throw this.unknownComponent(componentId);
    const remote = this.remoteRows(this.resolveId(remoteId));
    return {
      componentId,
      remoteId,
      ...compareComponents(this.discovered(componentId), {
        props: remote.props.map((prop) => ({
          key: prop.prop_id,
          type: prop.type,
          category: prop.category,
          ...(prop.required === null ? {} : { required: prop.required === 1 }),
          allowedValues: prop.allowedValues,
        })),
        slots: remote.slots.map((slot) => ({
          key: slot.slot_id,
          required: slot.required === 1,
          children: slot.children,
        })),
      }),
    };
  }

  tokens(offset: number, limit: number): unknown {
    const parameters = { session: this.sessionId };
    const total = Number((this.db.prepare(`SELECT count(DISTINCT name) AS n ${TOKENS_FROM}`).get(parameters) as Row).n);
    const entries = (
      this.db
        .prepare(
          `SELECT name,
            json_group_array(json_object('type', type, 'value', value)) FILTER (WHERE token_id IS NULL) AS discovered,
            json_group_array(json_object('id', token_id, 'type', type)) FILTER (WHERE token_id IS NOT NULL) AS remote
          ${TOKENS_FROM} GROUP BY name ORDER BY name LIMIT :limit OFFSET :offset`,
        )
        .all({ ...parameters, limit, offset }) as Array<{
        name: string;
        discovered: string | null;
        remote: string | null;
      }>
    ).map((row) => {
      const discovered = (row.discovered ? JSON.parse(row.discovered) : []) as Row[];
      const remote = (row.remote ? JSON.parse(row.remote) : []) as Row[];
      return present({
        name: row.name,
        discovered: discovered[0],
        remote: remote.length ? remote : undefined,
      });
    });
    return { total, offset, nextOffset: offset + entries.length < total ? offset + entries.length : null, entries };
  }

  private discovered(componentId: string): ComparedComponent {
    const allowed = this.grouped(
      this.db
        .prepare(
          'SELECT prop_name AS key, value FROM raw_prop_allowed_values WHERE session_id = ? AND component_id = ? ORDER BY prop_name, position',
        )
        .all(this.sessionId, componentId) as Array<{ key: string; value: string }>,
    );
    const children = this.children(componentId);
    const props = this.db
      .prepare(
        'SELECT name, type, category, required FROM raw_props WHERE session_id = ? AND component_id = ? ORDER BY position',
      )
      .all(this.sessionId, componentId) as Array<{
      name: string;
      type: string;
      category: PropCategory | null;
      required: number;
    }>;
    const slots = this.db
      .prepare('SELECT name, required FROM raw_slots WHERE session_id = ? AND component_id = ? ORDER BY position')
      .all(this.sessionId, componentId) as Array<{ name: string; required: number }>;
    return {
      props: props.map((prop) => ({
        key: prop.name,
        type: prop.type,
        ...(prop.category ? { category: prop.category } : {}),
        required: prop.required === 1,
        allowedValues: allowed.get(prop.name) ?? [],
      })),
      slots: slots.map((slot) => ({
        key: slot.name,
        required: slot.required === 1,
        children: children.get(slot.name) ?? [],
      })),
    };
  }

  private remoteRows(id: string) {
    const allowed = this.grouped(
      (
        this.db
          .prepare(
            'SELECT category, prop_id, value_json FROM remote_prop_allowed_values WHERE session_id = ? AND component_id = ? ORDER BY category, prop_id, position',
          )
          .all(this.sessionId, id) as Array<{ category: string; prop_id: string; value_json: string }>
      ).map((row) => ({ key: `${row.category}\0${row.prop_id}`, value: JSON.parse(row.value_json) as unknown })),
    );
    const children = this.children(id);
    const props = (
      this.db
        .prepare(
          'SELECT category, prop_id, name, type, required, description, default_json, definition_json FROM remote_props WHERE session_id = ? AND component_id = ? ORDER BY category, position',
        )
        .all(this.sessionId, id) as unknown as RemotePropRow[]
    ).map((prop) => ({ ...prop, allowedValues: allowed.get(`${prop.category}\0${prop.prop_id}`) ?? [] }));
    const slots = (
      this.db
        .prepare(
          'SELECT slot_id, name, required, validations_json FROM remote_slots WHERE session_id = ? AND component_id = ? ORDER BY position',
        )
        .all(this.sessionId, id) as unknown as RemoteSlotRow[]
    ).map((slot) => ({ ...slot, children: children.get(slot.slot_id) ?? [] }));
    return { props, slots };
  }

  private children(parentId: string): Map<string, string[]> {
    return this.grouped(
      (this.db.prepare(CHILDREN_SQL).all(this.sessionId, parentId) as Array<{ slot_name: string; child: string }>).map(
        (row) => ({ key: row.slot_name, value: row.child }),
      ),
    );
  }

  private grouped<T>(rows: ReadonlyArray<{ key: string; value: T }>): Map<string, T[]> {
    const groups = new Map<string, T[]>();
    for (const row of rows) groups.set(row.key, [...(groups.get(row.key) ?? []), row.value]);
    return groups;
  }

  private resolveId(id: string): string {
    if (
      this.db
        .prepare('SELECT 1 FROM remote_components WHERE session_id = ? AND component_id = ?')
        .get(this.sessionId, id)
    )
      return id;
    throw this.unknownRemote(id);
  }

  private resolve(idOrName: string): string {
    if (isRemoteComponentId(idOrName)) return this.resolveId(idOrName);
    const matches = this.db
      .prepare(
        'SELECT component_id AS id, name FROM remote_components WHERE session_id = ? AND name_key = ? ORDER BY position',
      )
      .all(this.sessionId, simplifyNameForComparison(idOrName)) as Array<{ id: string; name: string }>;
    const exact = matches.filter((match) => match.name === idOrName);
    const chosen = exact.length ? exact : matches;
    if (chosen.length === 1) return chosen[0]!.id;
    if (chosen.length > 1)
      throw new Error(
        `Ambiguous space component name: ${idOrName}. Matches: ${chosen.map((match) => `${match.id} (${match.name})`).join(', ')}`,
      );
    throw this.unknownRemote(idOrName);
  }

  private unknownRemote(key: string): Error {
    const byId = isRemoteComponentId(key);
    const target = byId ? key : simplifyNameForComparison(key);
    const closest = (
      this.db
        .prepare('SELECT component_id AS id, name, name_key FROM remote_components WHERE session_id = ?')
        .all(this.sessionId) as Array<{ id: string; name: string; name_key: string }>
    )
      .map((row) => ({
        label: `${row.id} (${row.name})`,
        edits: countCharacterEdits(target, byId ? row.id : row.name_key),
      }))
      .sort((a, b) => a.edits - b.edits || a.label.localeCompare(b.label))
      .slice(0, SIMILAR_IN_ERRORS)
      .map((row) => row.label);
    return new Error(
      closest.length
        ? `Unknown space component: ${key}. Closest: ${closest.join(', ')}`
        : `Unknown space component: ${key}. This session has no space components`,
    );
  }
}
