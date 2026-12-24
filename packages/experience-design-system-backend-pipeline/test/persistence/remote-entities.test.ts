import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import {
  SLOT_LINKS_SQL,
  remoteComponentReferences,
  sessionComponentReferences,
} from '../../src/persistence/src/session/repositories/component-links.js';
import {
  loadRemoteEntities,
  replaceRemoteEntities,
} from '../../src/persistence/src/session/repositories/remote-entities.js';
import type {
  ExistingContentfulEntities,
  FetchedContentfulEntities,
} from '../../src/steps/generation/src/types/existing-entities.js';

const recorded = (): FetchedContentfulEntities =>
  JSON.parse(
    readFileSync(new URL('./fixtures/space-response.json', import.meta.url), 'utf8'),
  ) as FetchedContentfulEntities;

const open = () => {
  const db = session.openPipelineDb(':memory:');
  const { sessionId } = session.getOrCreateSession(db, undefined, undefined, { command: 'analyze extract' });
  return { db, sessionId };
};

const rows = (db: DatabaseSync, sql: string, ...params: string[]) =>
  db
    .prepare(sql)
    .all(...params)
    .map((row) => ({ ...row }));

const readerShape = (
  fetched: FetchedContentfulEntities,
  nameKeys: Record<string, string>,
): ExistingContentfulEntities => ({
  components: fetched.components.map((component) => ({
    sys: { id: component.sys.id, version: component.sys.version },
    name: component.name,
    nameKey: nameKeys[component.sys.id]!,
    description: component.description,
    contentProperties: component.contentProperties,
    designProperties: component.designProperties,
    slots: component.slots ?? [],
  })),
  tokens: fetched.tokens.map((token) => ({ sys: { id: token.sys.id }, name: token.name, type: token.type })),
});

describe('remote entities', () => {
  it('normalizes a recorded space response into rows keyed by the remote component id', () => {
    const { db, sessionId } = open();
    replaceRemoteEntities(db, sessionId, recorded());

    expect(
      rows(
        db,
        'SELECT component_id, name, name_key, description, version FROM remote_components WHERE session_id = ? ORDER BY component_id',
        sessionId,
      ),
    ).toEqual([
      {
        component_id: 'remote:badge',
        name: 'Badge',
        name_key: 'badge',
        description: 'A small status label.',
        version: 1,
      },
      {
        component_id: 'remote:btnPrimary',
        name: 'Btn-Primary',
        name_key: 'btnprimary',
        description: 'The main call to action.',
        version: 7,
      },
      { component_id: 'remote:card', name: 'Cards', name_key: 'card', description: '', version: 3 },
    ]);
    expect(
      rows(
        db,
        `SELECT prop_id, name, category, type, required, description, default_json, definition_json, position
         FROM remote_props WHERE session_id = ? AND component_id = 'remote:btnPrimary' ORDER BY category, position`,
        sessionId,
      ),
    ).toEqual([
      {
        prop_id: 'label',
        name: 'Label',
        category: 'content',
        type: 'String',
        required: 1,
        description: null,
        default_json: '"Go"',
        definition_json: null,
        position: 0,
      },
      {
        prop_id: 'size',
        name: 'Size',
        category: 'content',
        type: 'String',
        required: 0,
        description: 'How big the button is.',
        default_json: '"md"',
        definition_json: null,
        position: 1,
      },
      {
        prop_id: 'links',
        name: 'Links',
        category: 'content',
        type: 'Array',
        required: 0,
        description: null,
        default_json: null,
        definition_json: '{"items":{"type":"Record","fields":{"href":{"type":"String"},"text":{"type":"String"}}}}',
        position: 2,
      },
      {
        prop_id: 'background',
        name: 'Background',
        category: 'design',
        type: 'DTCG.Color',
        required: null,
        description: 'Fill color.',
        default_json: '{"type":"DesignToken","value":"tok-brand"}',
        definition_json: null,
        position: 0,
      },
      {
        prop_id: 'rounded',
        name: 'Rounded',
        category: 'design',
        type: 'Boolean',
        required: null,
        description: null,
        default_json: '{"type":"ManualDesignValue","value":true}',
        definition_json: null,
        position: 1,
      },
      {
        prop_id: 'testId',
        name: 'Test id',
        category: 'design',
        type: 'String',
        required: null,
        description: null,
        default_json: null,
        definition_json: '{"validations":[{"regexp":{"pattern":"^[a-z-]+$"}}]}',
        position: 2,
      },
    ]);
    expect(
      rows(
        db,
        'SELECT component_id, category, prop_id, position, value_json FROM remote_prop_allowed_values WHERE session_id = ? ORDER BY prop_id, position',
        sessionId,
      ),
    ).toEqual([
      {
        component_id: 'remote:btnPrimary',
        category: 'design',
        prop_id: 'background',
        position: 0,
        value_json: '"tok-brand"',
      },
      {
        component_id: 'remote:btnPrimary',
        category: 'design',
        prop_id: 'background',
        position: 1,
        value_json: '"tok-accent"',
      },
      { component_id: 'remote:btnPrimary', category: 'content', prop_id: 'size', position: 0, value_json: '"sm"' },
      { component_id: 'remote:btnPrimary', category: 'content', prop_id: 'size', position: 1, value_json: '"md"' },
      { component_id: 'remote:btnPrimary', category: 'content', prop_id: 'size', position: 2, value_json: '"lg"' },
    ]);
    expect(
      rows(
        db,
        'SELECT component_id, slot_id, name, required, validations_json, position FROM remote_slots WHERE session_id = ? ORDER BY position',
        sessionId,
      ),
    ).toEqual([
      {
        component_id: 'remote:card',
        slot_id: 'actions',
        name: 'Actions',
        required: 0,
        validations_json: '[{"size":{"max":2}}]',
        position: 0,
      },
      { component_id: 'remote:card', slot_id: 'body', name: 'Body', required: 1, validations_json: '[]', position: 1 },
    ]);
    expect(
      rows(
        db,
        'SELECT parent_id, kind, slot_name, child_id, decided_by FROM component_links WHERE session_id = ? ORDER BY child_id',
        sessionId,
      ),
    ).toEqual([
      { parent_id: 'remote:card', kind: 'slot', slot_name: 'actions', child_id: 'remote:badge', decided_by: 'host' },
      {
        parent_id: 'remote:card',
        kind: 'slot',
        slot_name: 'actions',
        child_id: 'remote:btnPrimary',
        decided_by: 'host',
      },
    ]);
    expect(
      rows(db, 'SELECT token_id, name, type FROM remote_tokens WHERE session_id = ? ORDER BY token_id', sessionId),
    ).toEqual([
      { token_id: 'remote:tok-accent', name: 'color.accent', type: 'DTCG.Color' },
      { token_id: 'remote:tok-brand', name: 'color.brand', type: 'DTCG.Color' },
      { token_id: 'remote:tok-space-md', name: 'spacing/md', type: 'DTCG.Dimension' },
    ]);
  });

  it('reads the rows back as the entities the readers used', () => {
    const { db, sessionId } = open();
    const fetched = recorded();
    replaceRemoteEntities(db, sessionId, fetched);

    expect(loadRemoteEntities(db, sessionId)).toEqual(
      readerShape(fetched, { btnPrimary: 'btnprimary', card: 'card', badge: 'badge' }),
    );
  });

  it('returns nothing for a session whose space was never fetched or is empty', () => {
    const { db, sessionId } = open();
    expect(loadRemoteEntities(db, sessionId)).toBeUndefined();
    replaceRemoteEntities(db, sessionId, { components: [], tokens: [] });
    expect(loadRemoteEntities(db, sessionId)).toBeUndefined();
  });

  it('replaces the detail on a new fetch and keeps the ids of components still in the space', () => {
    const { db, sessionId } = open();
    session.storeRawComponents(db, sessionId, [
      {
        name: 'Shell',
        source: '/src/Shell.tsx',
        framework: 'react',
        props: [],
        slots: [{ name: 'actions', isDefault: false }],
      },
    ]);
    const [shell] = session.loadRawComponents(db, sessionId);
    replaceRemoteEntities(db, sessionId, recorded());
    db.prepare(
      "INSERT INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by) VALUES (?, ?, 'slot', 'actions', 'remote:badge', 'user')",
    ).run(sessionId, shell!.component_id);

    const next = recorded();
    next.components = next.components.filter((component) => component.sys.id !== 'card');
    next.components[0]!.name = 'Button';
    next.tokens = next.tokens.slice(0, 1);
    replaceRemoteEntities(db, sessionId, next);

    expect(
      rows(
        db,
        "SELECT component_id FROM components WHERE session_id = ? AND origin = 'remote' ORDER BY component_id",
        sessionId,
      ),
    ).toEqual([{ component_id: 'remote:badge' }, { component_id: 'remote:btnPrimary' }]);
    expect(
      rows(db, 'SELECT name, name_key FROM remote_components WHERE session_id = ? ORDER BY name', sessionId),
    ).toEqual([
      { name: 'Badge', name_key: 'badge' },
      { name: 'Button', name_key: 'button' },
    ]);
    expect(rows(db, 'SELECT count(*) AS n FROM remote_slots WHERE session_id = ?', sessionId)).toEqual([{ n: 0 }]);
    expect(rows(db, 'SELECT parent_id, child_id FROM component_links WHERE session_id = ?', sessionId)).toEqual([
      { parent_id: shell!.component_id, child_id: 'remote:badge' },
    ]);
    expect(rows(db, 'SELECT token_id FROM remote_tokens WHERE session_id = ?', sessionId)).toEqual([
      { token_id: 'remote:tok-brand' },
    ]);
  });

  it('rolls the whole fetch back when a row cannot be written', () => {
    const { db, sessionId } = open();
    replaceRemoteEntities(db, sessionId, recorded());
    const broken = recorded();
    broken.components.push(broken.components[0]!);

    expect(() => replaceRemoteEntities(db, sessionId, broken)).toThrow();
    expect(loadRemoteEntities(db, sessionId)?.components).toHaveLength(3);
  });

  it('rolls the whole fetch back when a component is missing a stored field', () => {
    const { db, sessionId } = open();
    replaceRemoteEntities(db, sessionId, recorded());
    const broken = recorded();
    (broken.components[1] as { description?: string }).description = undefined;

    expect(() => replaceRemoteEntities(db, sessionId, broken)).toThrow();
    expect(loadRemoteEntities(db, sessionId)?.components.map((component) => component.description)).toEqual([
      'The main call to action.',
      '',
      'A small status label.',
    ]);
  });

  it('keeps space slot links out of the slot links review and apply read', () => {
    const { db, sessionId } = open();
    replaceRemoteEntities(db, sessionId, recorded());

    expect(rows(db, `SELECT * FROM (${SLOT_LINKS_SQL}) WHERE session_id = ?`, sessionId)).toEqual([]);
    expect(session.loadRawComponents(db, sessionId)).toEqual([]);
  });

  it('names space components by name and by id when matching references', () => {
    const { db, sessionId } = open();
    replaceRemoteEntities(db, sessionId, recorded());

    expect(remoteComponentReferences(db, sessionId)).toEqual([
      ['Btn-Primary', 'remote:btnPrimary'],
      ['btnPrimary', 'remote:btnPrimary'],
      ['Cards', 'remote:card'],
      ['card', 'remote:card'],
      ['Badge', 'remote:badge'],
      ['badge', 'remote:badge'],
    ]);
    expect(sessionComponentReferences(db, sessionId).get('Cards')).toEqual(['remote:card']);
  });
});
