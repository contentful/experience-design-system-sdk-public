import type { DatabaseSync } from 'node:sqlite';
import type {
  ComponentSlotDefinition,
  ComponentTypeContentProperty,
  ComponentTypeDesignProperty,
} from 'contentful-management';
import { simplifyNameForComparison } from '../../../../steps/generation/src/helpers/existing-entities/simplify-name-for-comparison.js';
import type {
  ExistingComponent,
  ExistingContentfulEntities,
  ExistingToken,
  FetchedContentfulEntities,
} from '../../../../steps/generation/src/types/existing-entities.js';
import { prepareSlotLinkWrite } from './component-links.js';
import { remoteComponentId } from './components.js';
import { withTransaction } from './shared/with-transaction.js';

export const REMOTE_ENTITIES_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS remote_components (
  session_id    TEXT NOT NULL,
  component_id  TEXT NOT NULL,
  name          TEXT NOT NULL,
  name_key      TEXT NOT NULL,
  description   TEXT NOT NULL,
  version       INTEGER NOT NULL,
  position      INTEGER NOT NULL,
  PRIMARY KEY (session_id, component_id),
  FOREIGN KEY (session_id, component_id) REFERENCES components(session_id, component_id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_remote_components_name_key ON remote_components(session_id, name_key);

CREATE TABLE IF NOT EXISTS remote_props (
  session_id       TEXT NOT NULL,
  component_id     TEXT NOT NULL,
  category         TEXT NOT NULL CHECK (category IN ('content', 'design')),
  prop_id          TEXT NOT NULL,
  name             TEXT NOT NULL,
  type             TEXT NOT NULL,
  required         INTEGER CHECK (required IN (0, 1)),
  description      TEXT,
  default_json     TEXT,
  definition_json  TEXT,
  position         INTEGER NOT NULL,
  PRIMARY KEY (session_id, component_id, category, prop_id),
  FOREIGN KEY (session_id, component_id) REFERENCES remote_components(session_id, component_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS remote_prop_allowed_values (
  session_id    TEXT NOT NULL,
  component_id  TEXT NOT NULL,
  category      TEXT NOT NULL,
  prop_id       TEXT NOT NULL,
  position      INTEGER NOT NULL,
  value_json    TEXT NOT NULL,
  PRIMARY KEY (session_id, component_id, category, prop_id, position),
  FOREIGN KEY (session_id, component_id, category, prop_id)
    REFERENCES remote_props(session_id, component_id, category, prop_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS remote_slots (
  session_id        TEXT NOT NULL,
  component_id      TEXT NOT NULL,
  slot_id           TEXT NOT NULL,
  name              TEXT NOT NULL,
  required          INTEGER NOT NULL CHECK (required IN (0, 1)),
  validations_json  TEXT NOT NULL,
  position          INTEGER NOT NULL,
  PRIMARY KEY (session_id, component_id, slot_id),
  FOREIGN KEY (session_id, component_id) REFERENCES remote_components(session_id, component_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS remote_tokens (
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  token_id    TEXT NOT NULL,
  name        TEXT NOT NULL,
  type        TEXT NOT NULL,
  position    INTEGER NOT NULL,
  PRIMARY KEY (session_id, token_id)
) WITHOUT ROWID;
`;

const SAME_SPACE_COMPONENT_SOURCE = 'crn:contentful:::experience:spaces/$self/environments/$self';
const REMOTE_PREFIX_LENGTH = remoteComponentId('').length;

type PropCategory = 'content' | 'design';
type SpaceProperty = ComponentTypeContentProperty | ComponentTypeDesignProperty;

interface PropRow {
  component_id: string;
  category: PropCategory;
  prop_id: string;
  name: string;
  type: string;
  required: number | null;
  description: string | null;
  default_json: string | null;
  definition_json: string | null;
}

const json = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));

function splitProperty(category: PropCategory, property: SpaceProperty) {
  const {
    id,
    name,
    type,
    required,
    description,
    defaultValue,
    fallbackValue,
    values,
    allowedResources,
    ...definition
  } = property as SpaceProperty & {
    required?: boolean;
    description?: string;
    defaultValue?: unknown;
    fallbackValue?: unknown;
    values?: unknown[];
    allowedResources?: Array<{ value: string }>;
  };
  const tokens = category === 'design' ? allowedResources?.map((resource) => resource.value) : undefined;
  return {
    id,
    name,
    type,
    required: required === undefined ? null : Number(required),
    description: description ?? null,
    defaultJson: json(category === 'content' ? defaultValue : fallbackValue),
    definitionJson: Object.keys(definition).length > 0 ? JSON.stringify(definition) : null,
    allowedValues: values ?? tokens ?? [],
  };
}

export function replaceRemoteEntities(db: DatabaseSync, sessionId: string, fetched: FetchedContentfulEntities): void {
  const ids = JSON.stringify([...new Set(fetched.components.map((component) => remoteComponentId(component.sys.id)))]);
  withTransaction(db, () => {
    db.prepare(
      "DELETE FROM components WHERE session_id = ? AND origin = 'remote' AND component_id NOT IN (SELECT value FROM json_each(?))",
    ).run(sessionId, ids);
    db.prepare('INSERT OR IGNORE INTO components (session_id, component_id) SELECT ?, value FROM json_each(?)').run(
      sessionId,
      ids,
    );
    db.prepare('DELETE FROM remote_components WHERE session_id = ?').run(sessionId);
    db.prepare(
      "DELETE FROM component_links WHERE session_id = ? AND kind = 'slot' AND parent_id IN (SELECT component_id FROM components WHERE session_id = ? AND origin = 'remote')",
    ).run(sessionId, sessionId);
    db.prepare('DELETE FROM remote_tokens WHERE session_id = ?').run(sessionId);

    const insertComponent = db.prepare(
      'INSERT INTO remote_components (session_id, component_id, name, name_key, description, version, position) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const insertProp = db.prepare(
      `INSERT INTO remote_props (session_id, component_id, category, prop_id, name, type, required, description, default_json, definition_json, position)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertAllowedValue = db.prepare(
      'INSERT INTO remote_prop_allowed_values (session_id, component_id, category, prop_id, position, value_json) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertSlot = db.prepare(
      'INSERT INTO remote_slots (session_id, component_id, slot_id, name, required, validations_json, position) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const writeSlotLink = prepareSlotLinkWrite(db);
    const insertToken = db.prepare(
      'INSERT INTO remote_tokens (session_id, token_id, name, type, position) VALUES (?, ?, ?, ?, ?)',
    );

    fetched.components.forEach((component, componentPosition) => {
      const componentId = remoteComponentId(component.sys.id);
      insertComponent.run(
        sessionId,
        componentId,
        component.name,
        simplifyNameForComparison(component.name),
        component.description,
        component.sys.version,
        componentPosition,
      );
      const lists: Array<[PropCategory, SpaceProperty[]]> = [
        ['content', component.contentProperties],
        ['design', component.designProperties],
      ];
      for (const [category, properties] of lists)
        properties.forEach((property, position) => {
          const prop = splitProperty(category, property);
          insertProp.run(
            sessionId,
            componentId,
            category,
            prop.id,
            prop.name,
            prop.type,
            prop.required,
            prop.description,
            prop.defaultJson,
            prop.definitionJson,
            position,
          );
          prop.allowedValues.forEach((value, index) =>
            insertAllowedValue.run(sessionId, componentId, category, prop.id, index, JSON.stringify(value)),
          );
        });
      (component.slots ?? []).forEach((slot, position) => {
        insertSlot.run(
          sessionId,
          componentId,
          slot.id,
          slot.name,
          Number(slot.required),
          JSON.stringify(slot.validations),
          position,
        );
        for (const resource of slot.allowedResources ?? [])
          for (const childId of resource.allowedTypes)
            writeSlotLink(sessionId, componentId, slot.id, remoteComponentId(childId), 'host');
      });
    });
    fetched.tokens.forEach((token, position) =>
      insertToken.run(sessionId, remoteComponentId(token.sys.id), token.name, token.type, position),
    );
  });
}

function toProperty(row: PropRow, allowedValues: unknown[] | undefined): SpaceProperty {
  const property: Record<string, unknown> = { id: row.prop_id, name: row.name, type: row.type };
  if (row.required !== null) property['required'] = row.required === 1;
  if (row.description !== null) property['description'] = row.description;
  if (row.default_json !== null)
    property[row.category === 'content' ? 'defaultValue' : 'fallbackValue'] = JSON.parse(row.default_json);
  if (allowedValues && row.category === 'content') property['values'] = allowedValues;
  if (allowedValues && row.category === 'design')
    property['allowedResources'] = allowedValues.map((value) => ({ type: 'DesignToken', value }));
  return { ...property, ...(row.definition_json ? JSON.parse(row.definition_json) : {}) } as SpaceProperty;
}

export function loadRemoteEntities(db: DatabaseSync, sessionId: string): ExistingContentfulEntities | undefined {
  const components = loadComponents(db, sessionId);
  const tokens = loadRemoteTokens(db, sessionId);
  if (components.length === 0 && tokens.length === 0) return undefined;
  return { components, tokens };
}

export function loadRemoteComponent(
  db: DatabaseSync,
  sessionId: string,
  componentId: string,
): ExistingComponent | undefined {
  return loadComponents(db, sessionId, componentId)[0];
}

function loadComponents(db: DatabaseSync, sessionId: string, componentId?: string): ExistingComponent[] {
  const only = (column: string) => (componentId === undefined ? '' : ` AND ${column} = ?`);
  const all = <T>(sql: string): T[] =>
    db.prepare(sql).all(...(componentId === undefined ? [sessionId] : [sessionId, componentId])) as T[];
  const components = all<{
    component_id: string;
    name: string;
    name_key: string;
    description: string;
    version: number;
  }>(
    `SELECT component_id, name, name_key, description, version FROM remote_components WHERE session_id = ?${only('component_id')} ORDER BY position`,
  );
  if (components.length === 0) return [];

  const allowed = new Map<string, unknown[]>();
  for (const row of all<{ component_id: string; category: string; prop_id: string; value_json: string }>(
    `SELECT component_id, category, prop_id, value_json FROM remote_prop_allowed_values WHERE session_id = ?${only('component_id')} ORDER BY component_id, category, prop_id, position`,
  )) {
    const key = `${row.component_id}\0${row.category}\0${row.prop_id}`;
    const values = allowed.get(key) ?? [];
    values.push(JSON.parse(row.value_json));
    allowed.set(key, values);
  }
  const byComponent = new Map<string, ExistingComponent>(
    components.map((row) => [
      row.component_id,
      {
        sys: { id: row.component_id.slice(REMOTE_PREFIX_LENGTH), version: row.version },
        name: row.name,
        nameKey: row.name_key,
        description: row.description,
        contentProperties: [],
        designProperties: [],
        slots: [],
      },
    ]),
  );
  for (const row of all<PropRow>(
    `SELECT component_id, category, prop_id, name, type, required, description, default_json, definition_json
     FROM remote_props WHERE session_id = ?${only('component_id')} ORDER BY component_id, category, position`,
  )) {
    const component = byComponent.get(row.component_id)!;
    const property = toProperty(row, allowed.get(`${row.component_id}\0${row.category}\0${row.prop_id}`));
    if (row.category === 'content') component.contentProperties.push(property as ComponentTypeContentProperty);
    else component.designProperties.push(property as ComponentTypeDesignProperty);
  }
  const children = new Map<string, string[]>();
  for (const row of all<{ parent_id: string; slot_name: string; child_id: string }>(
    `SELECT l.parent_id, l.slot_name, l.child_id FROM component_links l
     JOIN remote_components r ON r.session_id = l.session_id AND r.component_id = l.parent_id
     WHERE l.session_id = ?${only('l.parent_id')} AND l.kind = 'slot' ORDER BY l.parent_id, l.slot_name, l.child_id`,
  )) {
    const key = `${row.parent_id}\0${row.slot_name}`;
    children.set(key, [...(children.get(key) ?? []), row.child_id.slice(REMOTE_PREFIX_LENGTH)]);
  }
  for (const row of all<{
    component_id: string;
    slot_id: string;
    name: string;
    required: number;
    validations_json: string;
  }>(
    `SELECT component_id, slot_id, name, required, validations_json FROM remote_slots WHERE session_id = ?${only('component_id')} ORDER BY component_id, position`,
  )) {
    const allowedTypes = children.get(`${row.component_id}\0${row.slot_id}`);
    const slot: ComponentSlotDefinition = {
      id: row.slot_id,
      name: row.name,
      required: row.required === 1,
      validations: JSON.parse(row.validations_json),
      ...(allowedTypes
        ? { allowedResources: [{ type: 'Contentful:Component', source: SAME_SPACE_COMPONENT_SOURCE, allowedTypes }] }
        : {}),
    };
    byComponent.get(row.component_id)!.slots.push(slot);
  }
  return [...byComponent.values()];
}

export function loadRemoteTokens(db: DatabaseSync, sessionId: string): ExistingToken[] {
  const rows = db
    .prepare('SELECT token_id, name, type FROM remote_tokens WHERE session_id = ? ORDER BY position')
    .all(sessionId) as Array<{ token_id: string; name: string; type: ExistingToken['type'] }>;
  return rows.map((row) => ({ sys: { id: row.token_id.slice(REMOTE_PREFIX_LENGTH) }, name: row.name, type: row.type }));
}
