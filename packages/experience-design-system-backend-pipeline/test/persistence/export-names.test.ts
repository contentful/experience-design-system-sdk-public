import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  getOrCreateSession,
  loadCDFComponents,
  loadRawComponents,
  openPipelineDb,
  seedCDFFromPreviewResponse,
  storeCDFComponents,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { sessionComponentReferences } from '../../src/persistence/src/session/repositories/component-links.js';
import {
  loadRemoteEntities,
  replaceRemoteEntities,
} from '../../src/persistence/src/session/repositories/remote-entities.js';
import type { RemoteBinding } from '../../src/persistence/src/session/repositories/remote-bindings.js';
import {
  bindRemoteComponents,
  planNameQualifiers,
  type QualifiableComponent,
} from '../../src/persistence/src/session/services/component-identity.js';
import type {
  ExistingComponent,
  FetchedContentfulEntities,
} from '../../src/steps/generation/src/types/existing-entities.js';

const local = (component_id: string, name: string, source: string): QualifiableComponent => ({
  component_id,
  name,
  source,
});

const bound = (componentId: string, sysId: string): RemoteBinding => ({
  componentId,
  remoteComponentId: `remote:${sysId}`,
  basis: 'shape',
});

const noParents = () => [];

const keys = (locals: QualifiableComponent[], qualifiers: ReturnType<typeof planNameQualifiers>) => {
  const byId = new Map(qualifiers.map((q) => [q.componentId, q.qualifier]));
  return Object.fromEntries(locals.map((c) => [c.component_id, (byId.get(c.component_id) ?? '') + c.name]));
};

describe('planNameQualifiers', () => {
  it('leaves a unique name unchanged', () => {
    expect(
      planNameQualifiers([local('a', 'Card', 'src/Card.tsx'), local('b', 'Badge', 'src/Badge.tsx')], [], noParents),
    ).toEqual([]);
  });

  it('lets the bound collider keep the name and qualifies the others by folder', () => {
    const locals = [
      local('a', 'Button', 'src/forms/Button.tsx'),
      local('b', 'Button', 'src/nav/Button.tsx'),
      local('c', 'Button', 'src/Button.tsx'),
    ];
    const qualifiers = planNameQualifiers(locals, [bound('b', 'Button')], noParents);
    expect(qualifiers.map((q) => q.componentId)).toEqual(['a', 'c']);
    expect(qualifiers[0]!.qualifier).toBe('Forms');
    expect(qualifiers[1]!.qualifier).toMatch(/^[A-P][a-p]{5}$/);
  });

  it('gives the bare name to the shortest declaring path, then the lowest id, when none is bound', () => {
    expect(
      planNameQualifiers(
        [local('a', 'Button', 'src/ui/forms/Button.tsx'), local('b', 'Button', 'src/Button.tsx')],
        [],
        noParents,
      ),
    ).toEqual([{ componentId: 'a', qualifier: 'Forms' }]);
    expect(
      planNameQualifiers(
        [local('b', 'Button', 'src/nav/Button.tsx'), local('a', 'Button', 'src/forms/Button.tsx')],
        [],
        noParents,
      ),
    ).toEqual([{ componentId: 'b', qualifier: 'Nav' }]);
  });

  it('uses the shortest folder suffix that tells the colliders apart', () => {
    const locals = [
      local('a', 'Header', 'src/Header.tsx'),
      local('b', 'Header', 'packages/admin/forms/Header/index.tsx'),
      local('c', 'Header', 'packages/site/forms/Header/index.tsx'),
    ];
    expect(keys(locals, planNameQualifiers(locals, [], noParents))).toEqual({
      a: 'Header',
      b: 'AdminFormsHeader',
      c: 'SiteFormsHeader',
    });
  });

  it('never builds a folder qualifier from the folders every collider shares', () => {
    const locals = [
      local('a', 'Button', '/home/dev/project/x/src/Button.tsx'),
      local('b', 'Button', '/home/dev/project/src/Button.tsx'),
    ];
    const [qualifier] = planNameQualifiers(locals, [], noParents);
    expect(qualifier!.componentId).toBe('a');
    expect(qualifier!.qualifier).toBe('XSrc');
    const nested = [
      local('a', 'Button', '/home/dev/project/src/Button.tsx'),
      local('b', 'Button', '/home/dev/project/src/x/src/Button.jsx'),
    ];
    expect(planNameQualifiers(nested, [], noParents)).toEqual([{ componentId: 'b', qualifier: 'Src' }]);
  });

  it('falls back to the parent that renders or wraps it when the folders match', () => {
    const locals = [
      local('a', 'Header', 'src/Header.tsx'),
      local('b', 'Header', 'src/Header.jsx'),
      local('c', 'Header', 'src/Header.vue'),
    ];
    const parents: Record<string, string[]> = { b: ['Card'], c: ['Modal', 'Card'] };
    expect(
      keys(
        locals,
        planNameQualifiers(locals, [], (id) => parents[id] ?? []),
      ),
    ).toEqual({
      a: 'Header',
      b: 'CardHeader',
      c: 'ModalHeader',
    });
  });

  it('falls back to a short id hash when nothing else tells them apart', () => {
    const locals = [local('a', 'Icon', 'src/Icon.tsx'), local('b', 'Icon', 'src/Icon.jsx')];
    const [qualifier] = planNameQualifiers(locals, [], noParents);
    expect(qualifier!.componentId).toBe('b');
    expect(qualifier!.qualifier).toMatch(/^[A-P][a-p]{5}$/);
  });

  it('never qualifies into a name another component already exports', () => {
    const locals = [
      local('a', 'Button', 'src/Button.tsx'),
      local('b', 'Button', 'src/forms/Button.tsx'),
      local('c', 'FormsButton', 'lib/FormsButton.tsx'),
    ];
    const [qualifier] = planNameQualifiers(locals, [], noParents);
    expect(qualifier!.componentId).toBe('b');
    expect(qualifier!.qualifier).not.toBe('Forms');
  });

  it('never qualifies into the id of a space component it is not bound to', () => {
    const locals = [local('a', 'Button', 'src/Button.tsx'), local('b', 'Button', 'src/forms/Button.tsx')];
    const [qualifier] = planNameQualifiers(locals, [], noParents, ['FormsButton']);
    expect(qualifier!.componentId).toBe('b');
    expect(qualifier!.qualifier).toMatch(/^[A-P][a-p]{5}$/);
  });

  it('treats keys that differ only in case as taken', () => {
    const taken = planNameQualifiers(
      [
        local('a', 'Button', 'src/Button.tsx'),
        local('b', 'Button', 'src/forms/Button.tsx'),
        local('c', 'formsbutton', 'lib/formsbutton.tsx'),
      ],
      [],
      noParents,
    );
    expect(taken.map((q) => q.qualifier)).not.toContain('Forms');
    const caseOnly = planNameQualifiers(
      [
        local('a', 'Button', 'Button.tsx'),
        local('b', 'Button', 'src/UI/Button.tsx'),
        local('c', 'Button', 'src/ui/Button.tsx'),
      ],
      [],
      noParents,
    );
    expect(caseOnly.map((q) => q.componentId)).toEqual(['b', 'c']);
    expect(caseOnly.every((q) => /^[A-P][a-p]{5}$/.test(q.qualifier))).toBe(true);
  });

  it('keeps an exported key within 64 characters by shortening a folder qualifier', () => {
    const name = `Long${'x'.repeat(56)}`;
    const locals = [local('a', name, `src/${name}.tsx`), local('b', name, `src/deeplynested/${name}.tsx`)];
    expect(planNameQualifiers(locals, [], noParents)).toEqual([{ componentId: 'b', qualifier: 'Deep' }]);
  });

  it('gives the same qualifiers whatever the input order', () => {
    const locals = [
      local('a', 'Button', 'src/Button.tsx'),
      local('b', 'Button', 'src/forms/Button.tsx'),
      local('c', 'Button', 'src/Button.jsx'),
      local('d', 'Card', 'src/Card.tsx'),
      local('e', 'Card', 'src/Card.jsx'),
    ];
    const parents = (id: string) => (id === 'c' ? ['Panel'] : []);
    const first = planNameQualifiers(locals, [], parents);
    expect(planNameQualifiers([...locals].reverse(), [], parents)).toEqual(first);
    expect(keys(locals, first)).toMatchObject({ a: 'Button', b: 'FormsButton', c: 'PanelButton', d: 'Card' });
  });
});

const remote = (id: string, props: string[] = []): ExistingComponent =>
  ({
    sys: { id, version: 1 },
    name: id,
    description: '',
    contentProperties: props.map((prop) => ({ id: prop, name: prop, type: 'Symbol' })),
    designProperties: [],
    slots: [],
  }) as unknown as ExistingComponent;

const space = (components: ExistingComponent[]): FetchedContentfulEntities =>
  ({ components, tokens: [] }) as unknown as FetchedContentfulEntities;

describe('stored export names', () => {
  const setup = (spaceComponents: ExistingComponent[]) => {
    const db = openPipelineDb(':memory:');
    const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
    storeRawComponents(db, sessionId, [
      {
        name: 'Button',
        source: 'src/forms/Button.tsx',
        framework: 'react',
        props: [{ name: 'type', type: 'string', required: false }],
        slots: [],
      },
      {
        name: 'Button',
        source: 'src/nav/Button.tsx',
        framework: 'react',
        props: [{ name: 'href', type: 'string', required: false }],
        slots: [],
      },
    ]);
    replaceRemoteEntities(db, sessionId, space(spaceComponents));
    const bind = () =>
      bindRemoteComponents(
        db,
        sessionId,
        loadRawComponents(db, sessionId),
        loadRemoteEntities(db, sessionId)?.components ?? [],
      );
    const components = loadRawComponents(db, sessionId);
    const id = (source: string) => components.find((component) => component.source === source)!.component_id;
    storeCDFComponents(
      db,
      sessionId,
      components.map((component) => ({
        componentId: component.component_id,
        key: component.name,
        entry: { $type: 'component', $properties: {} },
      })),
    );
    return { db, sessionId, bind, id };
  };

  const qualifiers = (db: DatabaseSync, sessionId: string) =>
    db
      .prepare('SELECT name, name_qualifier FROM raw_components WHERE session_id = ? ORDER BY source')
      .all(sessionId)
      .map((row) => ({ ...row }));

  it('exports two same-name components as two distinct components under a stable name', () => {
    const { db, sessionId, bind, id } = setup([remote('Button', ['href'])]);
    try {
      const { exportKeys } = bind();
      expect(qualifiers(db, sessionId)).toEqual([
        { name: 'Button', name_qualifier: 'Forms' },
        { name: 'Button', name_qualifier: null },
      ]);
      expect(loadCDFComponents(db, sessionId).map(({ componentId, key }) => [componentId, key])).toEqual([
        [id('src/forms/Button.tsx'), 'FormsButton'],
        [id('src/nav/Button.tsx'), 'Button'],
      ]);
      expect(exportKeys.get(id('src/forms/Button.tsx'))).toBe('FormsButton');
      expect(sessionComponentReferences(db, sessionId).get('FormsButton')).toEqual([id('src/forms/Button.tsx')]);
      bind();
      expect(qualifiers(db, sessionId)).toEqual([
        { name: 'Button', name_qualifier: 'Forms' },
        { name: 'Button', name_qualifier: null },
      ]);
    } finally {
      db.close();
    }
  });

  it('leaves an unrelated space component alone when a qualified key would match it', () => {
    const { db, sessionId, bind, id } = setup([remote('FormsButton')]);
    try {
      const { exportKeys } = bind();
      expect(exportKeys.get(id('src/forms/Button.tsx'))).not.toBe('FormsButton');
      expect(new Set(loadCDFComponents(db, sessionId).map(({ key }) => key)).has('FormsButton')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('keeps the space component in the export so the preview shows no false removal', () => {
    const { db, sessionId, bind } = setup([remote('Button', ['href'])]);
    try {
      bind();
      const exported = new Set(loadCDFComponents(db, sessionId).map(({ key }) => key));
      const removed = loadRemoteEntities(db, sessionId)!.components.filter((c) => !exported.has(c.sys.id));
      expect(removed).toEqual([]);
      expect(exported.size).toBe(2);
      expect(seedCDFFromPreviewResponse(db, sessionId, [])).toBe(0);
    } finally {
      db.close();
    }
  });

  it('keeps a qualifier when generation or review later writes a parent link', () => {
    const db = openPipelineDb(':memory:');
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      storeRawComponents(
        db,
        sessionId,
        ['src/Header.tsx', 'src/Header.jsx', 'src/Card.tsx'].map((source) => ({
          name: source.includes('Card') ? 'Card' : 'Header',
          source,
          framework: 'react' as const,
          props: [],
          slots: [{ name: 'children', isDefault: true }],
        })),
      );
      const components = loadRawComponents(db, sessionId);
      const id = (source: string) => components.find((component) => component.source === source)!.component_id;
      const qualified = () => {
        bindRemoteComponents(db, sessionId, loadRawComponents(db, sessionId), []);
        return db
          .prepare(
            'SELECT component_id, name_qualifier FROM raw_components WHERE session_id = ? AND name_qualifier IS NOT NULL',
          )
          .all(sessionId)
          .map((row) => ({ ...row })) as Array<{ component_id: string; name_qualifier: string }>;
      };
      const first = qualified();
      expect(first).toHaveLength(1);
      expect(first[0]!.name_qualifier).toMatch(/^[A-P][a-p]{5}$/);
      for (const decidedBy of ['generate', 'user'])
        db.prepare(
          `INSERT OR IGNORE INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by)
           VALUES (?, ?, 'slot', 'children', ?, ?)`,
        ).run(sessionId, id('src/Card.tsx'), first[0]!.component_id, decidedBy);
      expect(qualified()).toEqual(first);
    } finally {
      db.close();
    }
  });

  it('clears a qualifier once the collision is gone', () => {
    const { db, sessionId, bind, id } = setup([]);
    try {
      bind();
      expect(qualifiers(db, sessionId).filter((row) => row.name_qualifier !== null)).toHaveLength(1);
      bindRemoteComponents(
        db,
        sessionId,
        loadRawComponents(db, sessionId, undefined, new Set([id('src/nav/Button.tsx')])),
        [],
      );
      expect(qualifiers(db, sessionId)).toEqual([
        { name: 'Button', name_qualifier: null },
        { name: 'Button', name_qualifier: null },
      ]);
    } finally {
      db.close();
    }
  });
});
