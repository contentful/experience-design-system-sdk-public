import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Project, ts } from 'ts-morph';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createStep,
  getOrCreateSession,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { captureSourceEvidence } from '../../src/steps/extraction/index.js';
import { extractReactComponents } from '../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { publishCapturedExtraction } from '../helpers/captured-extraction.js';
import { rebindGraph } from '../helpers/source-type-graphs.js';
import { sourceFileTextHash } from '../../src/steps/extraction/src/candidates/source-location.js';
import type { SourceCapture } from '../../src/steps/extraction/source-evidence/types.js';
import {
  validateSourceGraph,
  type PropertySourceGraph,
} from '../../../experience-design-system-types/src/property-contract/property-model.js';
import {
  capturedSourceTypeGraphFiles,
  loadPropSourceGraph,
  prepareSourceTypeGraphs,
} from '../../src/persistence/src/session/repositories/source-type-graphs.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { observeTypeProps } from '../../src/steps/extraction/src/candidates/source-candidates.js';
import type { SourceCandidate, SourceTypeGraph } from '../../src/steps/extraction/src/candidates/types.js';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';

const captured: SourceCapture['files'] = [];

function component(name: string, source: string, props: Array<{ name: string; required: boolean }>) {
  const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { target: ts.ScriptTarget.ESNext } });
  const file = project.createSourceFile(`/${name}.ts`, source);
  captured.push({
    fileId: `file-${name}`,
    canonicalPath: `/${name}.ts`,
    displayPath: `${name}.ts`,
    textHash: sourceFileTextHash(file),
    captured: { kind: 'full', text: file.getFullText() },
    roles: [],
    componentRefs: [],
  });
  const observations = observeTypeProps(
    file.getTypeAliasOrThrow('Props').getType(),
    props.map((prop) => ({ ...prop, type: 'unknown' })),
    `/${name}.ts`,
  );
  const lines = (prop: string) => {
    const at = observations.find((observation) => observation.name === prop)!.fact!.sourceGraph!.nodes[0]!
      .declarations[0]!;
    return { sourceStartLine: at.startLine!, sourceEndLine: at.endLine! };
  };
  return {
    name,
    source: `src/${name}.tsx`,
    framework: 'react',
    props: props.map((prop) => ({ ...prop, type: 'string', ...lines(prop.name) })),
    slots: [],
    sourceCandidates: observations.map(
      (observation) => ({ name: observation.name, facts: observation.fact ?? null }) as SourceCandidate,
    ),
  } satisfies RawComponentDefinition;
}

const graphOf = (definition: RawComponentDefinition, name: string): SourceTypeGraph =>
  definition.sourceCandidates!.find((candidate) => candidate.name === name)!.facts!.sourceGraph!;

describe('source type graphs', () => {
  let db: DatabaseSync;
  let sessionId: string;
  const files = () => capturedSourceTypeGraphFiles(captured);
  const store = (components: RawComponentDefinition[]) =>
    storeRawComponents(db, sessionId, components, {
      sourceTypeGraphs: prepareSourceTypeGraphs(components, files().bindLocation),
    });
  const load = (definition: RawComponentDefinition, name: string, graphFiles = files()) =>
    loadPropSourceGraph(db, sessionId, deriveComponentId(definition.name, definition.source), name, graphFiles);
  const expected = (definition: RawComponentDefinition, name: string, graphFiles = files()) =>
    rebindGraph(graphOf(definition, name), graphFiles.bindLocation);
  const rootIds = () =>
    Object.fromEntries(
      (
        db
          .prepare('SELECT name, source_root_id FROM raw_props WHERE session_id = ? ORDER BY name')
          .all(sessionId) as Array<{ name: string; source_root_id: string | null }>
      ).map((row) => [row.name, row.source_root_id]),
    );

  beforeEach(() => {
    db = openPipelineDb(':memory:');
    sessionId = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  });
  afterEach(() => db.close());

  const sizes = component('Sizes', `type Size = 'sm' | 'md'; type Props = { a: Size; b?: Size };`, [
    { name: 'a', required: true },
    { name: 'b', required: false },
  ]);
  const boxed = component(
    'Boxed',
    `type Size = 'sm' | 'md'; type Box = { size: Size; maybe?: Size }; type Props = { box: Box };`,
    [{ name: 'box', required: true }],
  );

  it('stores a type once for every prop that uses it and keeps requiredness on the occurrence', () => {
    store([sizes, boxed]);
    const roots = rootIds();
    expect(roots.a).toMatch(/^[a-f0-9]{64}$/);
    expect(roots.b).toBe(roots.a);
    const edges = db
      .prepare(
        'SELECT key, child_id, occurrence_json FROM type_edges WHERE session_id = ? AND parent_id = ? ORDER BY ordinal',
      )
      .all(sessionId, graphOf(boxed, 'box').nodes[0]!.compilerIdentity!.typeId) as Array<{
      key: string;
      child_id: string;
      occurrence_json: string;
    }>;
    expect(edges.map((edge) => edge.key)).toEqual(['size', 'maybe']);
    expect(edges[0]!.child_id).toBe(edges[1]!.child_id);
    expect(edges.map((edge) => JSON.parse(edge.occurrence_json).required)).toEqual([true, false]);
    const distinct = new Set(
      [sizes, boxed].flatMap((definition) =>
        definition.sourceCandidates!.flatMap((candidate) =>
          candidate.facts!.sourceGraph!.nodes.map((node) => node.compilerIdentity!.typeId),
        ),
      ),
    );
    expect(db.prepare('SELECT count(*) AS n FROM type_nodes WHERE session_id = ?').get(sessionId)).toEqual({
      n: distinct.size,
    });
    expect(load(sizes, 'a')?.nodes[0]?.required).toBe(true);
    expect(load(sizes, 'b')?.nodes[0]?.required).toBe(false);
  });

  it('reloads every stored prop graph equal to the extracted one', () => {
    const tree = component(
      'Tree',
      `type Tree = { label: string; children?: Tree[]; pair?: [Tree, label?: string] }; type Props = { tree: Tree; tone: 'info' | (string & {}); map?: Record<string, number> };`,
      [
        { name: 'tree', required: true },
        { name: 'tone', required: true },
        { name: 'map', required: false },
      ],
    );
    const shared = component(
      'Shared',
      `type Item = { a: string }; type Props = { pair: { left: Item; right: Item } };`,
      [{ name: 'pair', required: true }],
    );
    store([sizes, boxed, tree, shared]);
    for (const definition of [sizes, boxed, tree, shared])
      for (const prop of definition.props) expect(load(definition, prop.name)).toEqual(expected(definition, prop.name));
    expect(graphOf(tree, 'tree').nodes.some((node) => node.kind === 'reference')).toBe(true);
    const reuses = db
      .prepare('SELECT source_reuses_json FROM raw_props WHERE session_id = ? AND name = ?')
      .get(sessionId, 'pair') as { source_reuses_json: string };
    const pair = graphOf(shared, 'pair');
    const item = pair.nodes.find((node) => node.keyPath.join('.') === 'pair.left')!;
    expect(JSON.parse(reuses.source_reuses_json)).toEqual([[pair.rootId, 1, item.id]]);
    const libraryFiles = db
      .prepare('SELECT canonical_path FROM type_files WHERE session_id = ?')
      .all(sessionId) as Array<{ canonical_path: string }>;
    expect(libraryFiles.length).toBeGreaterThan(0);
    const locations = (
      db.prepare('SELECT content_json AS json FROM type_nodes WHERE session_id = ?').all(sessionId) as Array<{
        json: string;
      }>
    ).concat(
      db
        .prepare('SELECT occurrence_json AS json FROM type_edges WHERE session_id = ? AND occurrence_json IS NOT NULL')
        .all(sessionId) as Array<{ json: string }>,
    );
    for (const { json } of locations)
      expect(json).not.toMatch(/canonicalPath|textHash|binding|nullable|"discriminatorKeys"/);
  });

  it('sums the omitted count of every node and derives the graph coverage', () => {
    const wide = component(
      'Wide',
      `type Props = { wide: { ${Array.from({ length: 600 }, (_, index) => `f${index}: string;`).join(' ')} } };`,
      [{ name: 'wide', required: true }],
    );
    store([wide]);
    const graph = expected(wide, 'wide');
    expect(graph.coverage).toBe('partial');
    expect(graph.omittedCount).toBeGreaterThan(0);
    expect(load(wide, 'wide')).toEqual(graph);
  });

  it('keeps the root location when it disagrees with the prop lines', () => {
    const moved = { ...sizes, props: sizes.props.map((prop) => ({ ...prop, sourceStartLine: 99 })) };
    store([moved]);
    const rows = db
      .prepare('SELECT source_file_id, source_location_json FROM raw_props WHERE session_id = ? AND name = ?')
      .get(sessionId, 'a') as { source_file_id: string | null; source_location_json: string };
    expect(rows.source_file_id).toBeNull();
    expect(JSON.parse(rows.source_location_json)).toMatchObject({ fileId: 'file-Sizes' });
    for (const prop of moved.props) expect(load(moved, prop.name)).toEqual(expected(moved, prop.name));
  });

  it('stores a prop declared in a TypeScript lib file through its type file row', () => {
    const titled = component('Titled', `type Props = Pick<HTMLElement, 'title'>;`, [{ name: 'title', required: true }]);
    store([titled]);
    const row = db
      .prepare('SELECT source_file_id, source_location_json FROM raw_props WHERE session_id = ? AND name = ?')
      .get(sessionId, 'title') as { source_file_id: string | null; source_location_json: string };
    expect(row.source_file_id).toBeNull();
    const { fileKey } = JSON.parse(row.source_location_json) as { fileKey: string };
    expect(
      db.prepare('SELECT canonical_path FROM type_files WHERE session_id = ? AND file_key = ?').get(sessionId, fileKey),
    ).toEqual({ canonical_path: expect.stringMatching(/lib\.dom\.d\.ts$/) });
    const loaded = load(titled, 'title')!;
    expect(loaded).toEqual(expected(titled, 'title'));
    expect(loaded.nodes[0]!.declarations[0]!.binding).toBe('unavailable');
  });

  it('returns nothing for a prop without a stored graph', () => {
    store([
      {
        name: 'Plain',
        source: 'src/Plain.tsx',
        framework: 'react',
        props: [{ name: 'x', type: 'string', required: true }],
        slots: [],
      },
    ]);
    expect(load({ name: 'Plain', source: 'src/Plain.tsx' } as RawComponentDefinition, 'x')).toBeUndefined();
  });

  it('replaces the session graph rows when extraction runs again', () => {
    store([boxed]);
    store([sizes]);
    const kept = new Set(graphOf(sizes, 'a').nodes.map((node) => node.compilerIdentity!.typeId));
    const stored = db.prepare('SELECT node_id FROM type_nodes WHERE session_id = ?').all(sessionId) as Array<{
      node_id: string;
    }>;
    expect(new Set(stored.map((row) => row.node_id))).toEqual(kept);
  });

  it('asks for a re-run when the session database predates stored type graphs', () => {
    const old = new DatabaseSync(':memory:');
    old.exec('CREATE TABLE raw_props (session_id TEXT, component_id TEXT, name TEXT)');
    expect(() => loadPropSourceGraph(old, 's', 'c', 'x', files())).toThrow(
      'Source type graphs were not stored for this session; re-run extraction',
    );
    old.close();
  });

  const publish = async (root: string, filePaths: string[], storageDirectory: string) => {
    const extraction = await extractReactComponents(filePaths, undefined, { projectRoot: root });
    const capture = await captureSourceEvidence({
      projectRoot: root,
      filePaths,
      inventory: extraction.sourceInventory,
      compilerSources: extraction.compilerSources,
    });
    publishCapturedExtraction(
      db,
      {
        sessionId,
        stepId: createStep(db, sessionId, 'analyze extract', {}),
        components: extraction.components,
        scannedFiles: filePaths,
        capture,
      },
      { storageDirectory },
    );
    return { components: extraction.components, graphFiles: capturedSourceTypeGraphFiles(capture.files) };
  };

  it('stores the bound graph of every extracted prop with the extraction completion', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'source-type-graphs-'));
    try {
      const path = join(directory, 'Badge.tsx');
      writeFileSync(
        path,
        `type Tone = 'info' | 'warning';\nexport function Badge(props: { tone: Tone; label?: string }) { return <b>{props.label}</b>; }`,
      );
      const { components, graphFiles } = await publish(directory, [path], directory);
      const badge = components.find((definition) => definition.name === 'Badge')!;
      for (const name of ['tone', 'label']) {
        const loaded = load(badge, name, graphFiles)!;
        expect(loaded).toEqual(expected(badge, name, graphFiles));
        expect(loaded.nodes[0]!.declarations[0]).toMatchObject({ binding: 'verified', fileId: expect.any(String) });
        expect(validateSourceGraph(loaded as PropertySourceGraph)).toEqual([]);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it('round-trips every prop graph of an extracted project', async () => {
    const root = join(__dirname, '../../../experience-design-system-cli/test/e2e/fixtures/project');
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((entry) => {
        const path = join(dir, entry);
        return statSync(path).isDirectory() ? walk(path) : [path];
      });
    const directory = mkdtempSync(join(tmpdir(), 'source-type-graphs-'));
    try {
      const { components, graphFiles } = await publish(root, walk(root), directory);
      let compared = 0;
      for (const definition of components)
        for (const prop of definition.props) {
          const graph = definition.sourceCandidates?.find((candidate) => candidate.name === prop.name)?.facts
            ?.sourceGraph;
          expect(load(definition, prop.name, graphFiles)).toEqual(graph && rebindGraph(graph, graphFiles.bindLocation));
          if (graph) compared++;
        }
      expect(compared).toBeGreaterThan(5);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
