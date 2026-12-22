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
import {
  validateSourceGraph,
  type PropertySourceGraph,
} from '../../../experience-design-system-types/src/property-contract/property-model.js';
import {
  loadPropSourceGraph,
  prepareSourceTypeGraphs,
} from '../../src/persistence/src/session/repositories/source-type-graphs.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { observeTypeProps } from '../../src/steps/extraction/src/candidates/source-candidates.js';
import { extractComponents } from '../../src/steps/extraction/src/controller/extract-components-endpoint.js';
import type { SourceCandidate, SourceTypeGraph } from '../../src/steps/extraction/src/candidates/types.js';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';

function component(name: string, source: string, props: Array<{ name: string; required: boolean }>) {
  const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { target: ts.ScriptTarget.ESNext } });
  const file = project.createSourceFile(`/${name}.ts`, source);
  const observations = observeTypeProps(
    file.getTypeAliasOrThrow('Props').getType(),
    props.map((prop) => ({ ...prop, type: 'unknown' })),
    `/${name}.ts`,
  );
  return {
    name,
    source: `src/${name}.tsx`,
    framework: 'react',
    props: props.map((prop) => ({ ...prop, type: 'string' })),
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
  const store = (components: RawComponentDefinition[]) =>
    storeRawComponents(db, sessionId, components, { sourceTypeGraphs: prepareSourceTypeGraphs(components) });
  const load = (definition: RawComponentDefinition, name: string) =>
    loadPropSourceGraph(db, sessionId, deriveComponentId(definition.name, definition.source), name);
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
      for (const prop of definition.props) expect(load(definition, prop.name)).toEqual(graphOf(definition, prop.name));
    expect(graphOf(tree, 'tree').nodes.some((node) => node.kind === 'reference')).toBe(true);
    const envelope = db
      .prepare('SELECT source_graph_json FROM raw_props WHERE session_id = ? AND name = ?')
      .get(sessionId, 'pair') as { source_graph_json: string };
    expect(JSON.parse(envelope.source_graph_json).reuses).toHaveLength(1);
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
    expect(loadPropSourceGraph(db, sessionId, deriveComponentId('Plain', 'src/Plain.tsx'), 'x')).toBeUndefined();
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
    expect(() => loadPropSourceGraph(old, 's', 'c', 'x')).toThrow(
      'Source type graphs were not stored for this session; re-run extraction',
    );
    old.close();
  });

  it('stores the bound graph of every extracted prop with the extraction completion', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'source-type-graphs-'));
    try {
      const path = join(directory, 'Badge.tsx');
      writeFileSync(
        path,
        `type Tone = 'info' | 'warning';\nexport function Badge(props: { tone: Tone; label?: string }) { return <b>{props.label}</b>; }`,
      );
      const extraction = await extractReactComponents([path], undefined, { projectRoot: directory });
      publishCapturedExtraction(
        db,
        {
          sessionId,
          stepId: createStep(db, sessionId, 'analyze extract', {}),
          components: extraction.components,
          scannedFiles: [path],
          capture: await captureSourceEvidence({
            projectRoot: directory,
            filePaths: [path],
            inventory: extraction.sourceInventory,
            compilerSources: extraction.compilerSources,
          }),
        },
        { storageDirectory: directory },
      );
      const badge = extraction.components.find((definition) => definition.name === 'Badge')!;
      for (const name of ['tone', 'label']) {
        const loaded = load(badge, name)!;
        expect(loaded.nodes.map((node) => node.id)).toEqual(graphOf(badge, name).nodes.map((node) => node.id));
        expect(loaded.nodes[0]!.declarations[0]!.binding).toBe('verified');
        expect(validateSourceGraph(loaded as PropertySourceGraph)).toEqual([]);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it('round-trips every prop graph of an extracted project', async () => {
    const root = join(__dirname, '../../../experience-design-system-cli/test/e2e/fixtures/project');
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((entry) => {
        const path = join(dir, entry);
        return statSync(path).isDirectory() ? files(path) : [path];
      });
    const { components } = await extractComponents({
      filePaths: files(root),
      projectRoot: root,
      opts: { evidenceFilePaths: [] },
    });
    store(components);
    let compared = 0;
    for (const definition of components)
      for (const prop of definition.props) {
        const graph = definition.sourceCandidates?.find((candidate) => candidate.name === prop.name)?.facts
          ?.sourceGraph;
        expect(load(definition, prop.name)).toEqual(graph);
        if (graph) compared++;
      }
    expect(compared).toBeGreaterThan(5);
  }, 60_000);
});
