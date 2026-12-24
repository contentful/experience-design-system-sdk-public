import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  getOrCreateSession,
  loadCDFComponents,
  loadRawComponents,
  openPipelineDb,
  seedCDFFromPreviewResponse,
  seedDefaultsFromChangedItems,
  storeCDFComponents,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { sessionComponentReferences } from '../../src/persistence/src/session/repositories/component-links.js';
import {
  loadRemoteEntities,
  replaceRemoteEntities,
} from '../../src/persistence/src/session/repositories/remote-entities.js';
import {
  bindRemoteComponents,
  planRemoteBindings,
  type BindableComponent,
} from '../../src/persistence/src/session/services/component-identity.js';
import type {
  ExistingComponent,
  FetchedContentfulEntities,
} from '../../src/steps/generation/src/types/existing-entities.js';

const local = (id: string, name: string, props: string[] = [], slots: string[] = []): BindableComponent => ({
  component_id: id,
  name,
  source: `src/${name}.tsx`,
  props: props.map((prop) => ({ name: prop })),
  slots: slots.map((slot) => ({ name: slot })),
});

const remote = (id: string, props: string[] = [], slots: string[] = []): ExistingComponent =>
  ({
    sys: { id, version: 1 },
    name: id,
    nameKey: id.toLowerCase(),
    description: '',
    contentProperties: props.map((prop) => ({ id: prop, name: prop, type: 'Symbol' })),
    designProperties: [],
    slots: slots.map((slot) => ({ id: slot, name: slot, required: false, validations: [] })),
  }) as unknown as ExistingComponent;

const space = (components: ExistingComponent[]): FetchedContentfulEntities =>
  ({
    components: components.map(({ nameKey: _nameKey, ...component }) => component),
    tokens: [],
  }) as unknown as FetchedContentfulEntities;

describe('planRemoteBindings', () => {
  it('binds a single same-name match by name', () => {
    expect(planRemoteBindings([local('a', 'Card')], [remote('card')])).toEqual({
      bindings: [{ componentId: 'a', remoteComponentId: 'remote:card', basis: 'name' }],
      held: [],
    });
  });

  it('binds the collider whose props and slots match the space component', () => {
    const plan = planRemoteBindings(
      [local('a', 'Card', ['href']), local('b', 'Card', ['title', 'subtitle'], ['body'])],
      [remote('Card', ['title', 'subtitle'], ['body'])],
    );
    expect(plan).toEqual({
      bindings: [{ componentId: 'b', remoteComponentId: 'remote:Card', basis: 'shape' }],
      held: [],
    });
  });

  it('prefers the exact name over a case-only match before comparing shape', () => {
    expect(planRemoteBindings([local('a', 'card', ['x']), local('b', 'Card')], [remote('card')]).bindings).toEqual([
      { componentId: 'a', remoteComponentId: 'remote:card', basis: 'name' },
    ]);
  });

  it('holds colliders for review when nothing tells them apart', () => {
    expect(
      planRemoteBindings([local('a', 'Card', ['title']), local('b', 'Card', ['title'])], [remote('Card')]),
    ).toEqual({
      bindings: [],
      held: [
        { componentId: 'a', remoteComponentId: 'remote:Card' },
        { componentId: 'b', remoteComponentId: 'remote:Card' },
      ],
    });
  });

  it('holds one component between two case-variant space components with the same shape', () => {
    expect(planRemoteBindings([local('a', 'Card')], [remote('card'), remote('CARD')])).toEqual({
      bindings: [],
      held: [
        { componentId: 'a', remoteComponentId: 'remote:card' },
        { componentId: 'a', remoteComponentId: 'remote:CARD' },
      ],
    });
  });

  it('leaves components without a same-name space component unbound', () => {
    expect(planRemoteBindings([local('a', 'Badge')], [remote('card')])).toEqual({ bindings: [], held: [] });
  });

  it('binds a space component named after a parent-qualified key before matching by name', () => {
    const plan = planRemoteBindings(
      [local('a', 'Header'), local('b', 'Header')],
      [remote('Header'), remote('CardHeader')],
      (id) => (id === 'b' ? ['card'] : []),
    );
    expect(plan.bindings).toEqual([
      { componentId: 'b', remoteComponentId: 'remote:CardHeader', basis: 'name' },
      { componentId: 'a', remoteComponentId: 'remote:Header', basis: 'name' },
    ]);
  });

  it('holds a collider between two case-variant space components named after its qualified key', () => {
    const forms = { ...local('a', 'Button'), source: 'src/forms/Button.tsx' };
    expect(planRemoteBindings([forms], [remote('FormsButton'), remote('formsbutton')])).toEqual({
      bindings: [],
      held: [
        { componentId: 'a', remoteComponentId: 'remote:FormsButton' },
        { componentId: 'a', remoteComponentId: 'remote:formsbutton' },
      ],
    });
  });

  it('leaves a space component to the local component that has its name', () => {
    const forms = { ...local('a', 'Button'), source: 'src/forms/Button.tsx' };
    expect(planRemoteBindings([forms, local('b', 'FormsButton')], [remote('FormsButton')]).bindings).toEqual([
      { componentId: 'b', remoteComponentId: 'remote:FormsButton', basis: 'name' },
    ]);
  });
});

describe('stored remote bindings', () => {
  const setup = () => {
    const db = openPipelineDb(':memory:');
    const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
    storeRawComponents(db, sessionId, [
      {
        name: 'Card',
        source: 'src/a/Card.tsx',
        framework: 'react',
        props: [{ name: 'href', type: 'string', required: false }],
        slots: [],
      },
      {
        name: 'Card',
        source: 'src/b/Card.tsx',
        framework: 'react',
        props: [{ name: 'title', type: 'string', required: false }],
        slots: [{ name: 'body', isDefault: true }],
      },
      {
        name: 'Panel',
        source: 'src/Panel.tsx',
        framework: 'react',
        props: [],
        slots: [{ name: 'children', isDefault: true }],
      },
    ]);
    replaceRemoteEntities(
      db,
      sessionId,
      space([remote('card', ['title'], ['body']), remote('panel', [], ['children']), remote('hero')]),
    );
    const components = loadRawComponents(db, sessionId);
    const plan = bindRemoteComponents(db, sessionId, components, loadRemoteEntities(db, sessionId)!.components);
    const id = (source: string) => components.find((component) => component.source === source)!.component_id;
    return { db, sessionId, plan, id };
  };

  const rows = (db: DatabaseSync, sql: string, ...params: string[]) =>
    db
      .prepare(sql)
      .all(...params)
      .map((row) => ({ ...row }));

  it('stores one row per bound component and keeps local names', () => {
    const { db, sessionId, id } = setup();
    try {
      expect(
        rows(
          db,
          'SELECT component_id, remote_component_id, basis FROM remote_bindings WHERE session_id = ? ORDER BY remote_component_id',
          sessionId,
        ),
      ).toEqual([
        { component_id: id('src/b/Card.tsx'), remote_component_id: 'remote:card', basis: 'shape' },
        { component_id: id('src/Panel.tsx'), remote_component_id: 'remote:panel', basis: 'name' },
      ]);
      expect(rows(db, 'SELECT name FROM raw_components WHERE session_id = ? ORDER BY rowid', sessionId)).toEqual([
        { name: 'Card' },
        { name: 'Card' },
        { name: 'Panel' },
      ]);
    } finally {
      db.close();
    }
  });

  it('keeps a space component with no extracted match unbound and in place', () => {
    const { db, sessionId } = setup();
    try {
      expect(
        rows(db, "SELECT component_id FROM remote_components WHERE session_id = ? AND name = 'hero'", sessionId),
      ).toEqual([{ component_id: 'remote:hero' }]);
      expect(
        rows(
          db,
          "SELECT 1 FROM remote_bindings WHERE session_id = ? AND remote_component_id = 'remote:hero'",
          sessionId,
        ),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('records held colliders as binding signals and binds neither', () => {
    const db = openPipelineDb(':memory:');
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      storeRawComponents(
        db,
        sessionId,
        ['src/a/Card.tsx', 'src/b/Card.tsx'].map((source) => ({
          name: 'Card',
          source,
          framework: 'react' as const,
          props: [],
          slots: [],
        })),
      );
      replaceRemoteEntities(db, sessionId, space([remote('card')]));
      const components = loadRawComponents(db, sessionId);
      bindRemoteComponents(db, sessionId, components, loadRemoteEntities(db, sessionId)!.components);
      expect(rows(db, 'SELECT 1 FROM remote_bindings WHERE session_id = ?', sessionId)).toEqual([]);
      expect(
        rows(
          db,
          "SELECT component_id, reason, certainty, subject_id FROM component_signals WHERE session_id = ? AND category = 'binding' ORDER BY component_id",
          sessionId,
        ),
      ).toEqual(
        components
          .map((component) => component.component_id)
          .sort()
          .map((componentId) => ({
            component_id: componentId,
            reason: 'ambiguous-remote-match',
            certainty: 'ambiguous',
            subject_id: 'remote:card',
          })),
      );
      replaceRemoteEntities(db, sessionId, space([]));
      bindRemoteComponents(db, sessionId, components, []);
      expect(
        rows(db, "SELECT 1 FROM component_signals WHERE session_id = ? AND category = 'binding'", sessionId),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('exports bound components and slot children under the space id', () => {
    const { db, sessionId, id } = setup();
    try {
      const card = id('src/b/Card.tsx');
      storeCDFComponents(db, sessionId, [
        { componentId: card, key: 'card', entry: { $type: 'component', $properties: {} } },
        {
          componentId: id('src/Panel.tsx'),
          key: 'panel',
          entry: { $type: 'component', $properties: {}, $slots: { children: { $allowedComponents: ['card'] } } },
        },
      ]);
      expect(sessionComponentReferences(db, sessionId).get('card')).toEqual([card]);
      expect(loadCDFComponents(db, sessionId).map(({ key, entry }) => [key, entry.$slots])).toEqual([
        ['card', undefined],
        ['panel', { children: { $allowedComponents: ['card'] } }],
      ]);
    } finally {
      db.close();
    }
  });

  it('seeds preview answers into the bound component only', () => {
    const { db, sessionId, id } = setup();
    try {
      const summary = {
        id: 'card',
        name: 'card',
        contentProperties: ['title', 'href'],
        designProperties: [],
        slots: [],
        fullProperties: {
          title: { type: 'Symbol', category: 'content' as const, required: false, default: 'Hello' },
          href: { type: 'Symbol', category: 'content' as const, required: false, default: '/' },
        },
      };
      expect(seedCDFFromPreviewResponse(db, sessionId, [summary])).toBe(1);
      expect(seedDefaultsFromChangedItems(db, sessionId, [{ current: summary, proposed: {} }])).toBe(1);
      expect(
        rows(
          db,
          'SELECT component_id, name, cdf_type, default_value FROM raw_props WHERE session_id = ? AND cdf_type IS NOT NULL',
          sessionId,
        ),
      ).toEqual([{ component_id: id('src/b/Card.tsx'), name: 'title', cdf_type: 'string', default_value: 'Hello' }]);
    } finally {
      db.close();
    }
  });
});
