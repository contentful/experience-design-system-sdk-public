import type { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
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

  it('binds a space component whose id is a qualified key the collider could have exported', () => {
    const { db, bind, id } = setup([remote('FormsButton')]);
    try {
      const { exportKeys, bindings } = bind();
      expect(bindings).toEqual([
        { componentId: id('src/forms/Button.tsx'), remoteComponentId: 'remote:FormsButton', basis: 'name' },
      ]);
      expect(exportKeys.get(id('src/forms/Button.tsx'))).toBe('FormsButton');
      expect(exportKeys.get(id('src/nav/Button.tsx'))).toBe('Button');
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

describe('re-import after an export of same-name components', () => {
  type Local = { source: string; props: string[] };
  const db = openPipelineDb(':memory:');
  afterAll(() => db.close());

  const importSession = (locals: Local[], spaceComponents: ExistingComponent[]) => {
    const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
    storeRawComponents(
      db,
      sessionId,
      locals.map(({ source, props }) => ({
        name: 'Button',
        source,
        framework: 'react' as const,
        props: props.map((name) => ({ name, type: 'string', required: false })),
        slots: [],
      })),
    );
    replaceRemoteEntities(db, sessionId, space(spaceComponents));
    const plan = bindRemoteComponents(
      db,
      sessionId,
      loadRawComponents(db, sessionId),
      loadRemoteEntities(db, sessionId)?.components ?? [],
    );
    const bySource = (source: string) => {
      const componentId = loadRawComponents(db, sessionId).find((c) => c.source === source)!.component_id;
      return {
        key: plan.exportKeys.get(componentId),
        remote: plan.bindings.find((binding) => binding.componentId === componentId)?.remoteComponentId,
      };
    };
    return { plan, bySource };
  };

  const plain = { source: 'src/Button.tsx', props: ['label'] };
  const forms = { source: 'src/forms/Button.tsx', props: ['type'] };
  const exported = (locals: Local[]) => {
    const { plan, bySource } = importSession(locals, []);
    return {
      keys: Object.fromEntries(locals.map(({ source }) => [source, bySource(source).key])),
      space: locals.map(({ source, props }) => remote(bySource(source).key!, props)),
      plan,
    };
  };

  it('keeps each collider bound to the space component its export created', () => {
    const first = exported([plain, forms]);
    expect(first.keys).toEqual({ 'src/Button.tsx': 'Button', 'src/forms/Button.tsx': 'FormsButton' });
    for (let run = 0; run < 2; run++) {
      const { plan, bySource } = importSession([plain, forms], first.space);
      expect(bySource(plain.source)).toEqual({ key: 'Button', remote: 'remote:Button' });
      expect(bySource(forms.source)).toEqual({ key: 'FormsButton', remote: 'remote:FormsButton' });
      expect(plan.held).toEqual([]);
    }
  });

  it('keeps the qualified collider on its space component when the bound one is removed locally', () => {
    const first = exported([plain, forms]);
    const { plan, bySource } = importSession([forms], first.space);
    expect(bySource(forms.source)).toEqual({ key: 'FormsButton', remote: 'remote:FormsButton' });
    expect(plan.bindings).toHaveLength(1);
    expect(plan.held).toEqual([]);
  });

  it('keeps both bindings when the source order is swapped and the shapes now point the other way', () => {
    const first = exported([plain, forms]);
    const swapped = [
      { source: forms.source, props: plain.props },
      { source: plain.source, props: forms.props },
    ];
    const results = [0, 1].map(() => {
      const { bySource } = importSession(swapped, first.space);
      return [bySource(plain.source), bySource(forms.source)];
    });
    expect(results[0]).toEqual([
      { key: 'Button', remote: 'remote:Button' },
      { key: 'FormsButton', remote: 'remote:FormsButton' },
    ]);
    expect(results[1]).toEqual(results[0]);
  });

  it('leaves a collider that only shares a parent key to the name-only match', () => {
    const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
    const sources = ['src/Card.tsx', 'src/Card.jsx', 'src/CardGrid.tsx'];
    storeRawComponents(
      db,
      sessionId,
      sources.map((source, index) => ({
        name: index === 2 ? 'CardGrid' : 'Card',
        source,
        framework: 'react' as const,
        props: [{ name: ['title', 'img', 'items'][index]!, type: 'string', required: false }],
        slots: [],
      })),
    );
    const components = loadRawComponents(db, sessionId);
    const id = (source: string) => components.find((component) => component.source === source)!.component_id;
    for (const child of sources.slice(0, 2))
      db.prepare(
        `INSERT INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by)
         VALUES (?, ?, 'slot', 'children', ?, 'host')`,
      ).run(sessionId, id('src/CardGrid.tsx'), id(child));
    replaceRemoteEntities(
      db,
      sessionId,
      space([remote('Card', ['title']), remote('CardGridCard', ['img']), remote('CardGrid', ['items'])]),
    );
    const plan = bindRemoteComponents(
      db,
      sessionId,
      loadRawComponents(db, sessionId),
      loadRemoteEntities(db, sessionId)?.components ?? [],
    );
    expect(plan.bindings.map(({ componentId, remoteComponentId }) => [componentId, remoteComponentId]).sort()).toEqual(
      [
        [id('src/Card.jsx'), 'remote:CardGridCard'],
        [id('src/Card.tsx'), 'remote:Card'],
        [id('src/CardGrid.tsx'), 'remote:CardGrid'],
      ].sort(),
    );
    expect(plan.held).toEqual([]);
  });

  it('finds a collider exported under its id hash', () => {
    const twins = [
      { source: 'src/Button.tsx', props: ['label'] },
      { source: 'src/Button.jsx', props: ['label'] },
    ];
    const first = exported(twins);
    const hashed = first.space.find((component) => component.sys.id !== 'Button')!.sys.id;
    expect(hashed).toMatch(/^[A-P][a-p]{5}Button$/);
    const { bySource } = importSession(twins, first.space);
    expect(twins.map(({ source }) => bySource(source).key).sort()).toEqual(Object.values(first.keys).sort());
    expect(twins.every(({ source }) => bySource(source).remote === `remote:${bySource(source).key}`)).toBe(true);
  });

  it('holds two colliders that both match one space component by qualified key', () => {
    const { plan } = importSession(
      [
        { source: 'a/forms/Button.tsx', props: ['label'] },
        { source: 'b/forms/Button.tsx', props: ['label'] },
      ],
      [remote('FormsButton', ['label'])],
    );
    expect(plan.bindings).toEqual([]);
    expect(plan.held.map((held) => held.remoteComponentId)).toEqual(['remote:FormsButton', 'remote:FormsButton']);
  });
});
