import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  prepareAnalysisRepresentationCandidates,
  validateUnionAuthoringSource,
  type ClassifiedPropertyCall,
} from '@contentful/experience-design-system-types';
import { captureSourceEvidence } from '../src/steps/extraction/index.js';
import { extractReactComponents } from '../src/steps/extraction/src/framework-adapters/react/extractor.js';
import type { RawComponentDefinition } from '../src/steps/extraction/src/types/component.js';
import {
  createStep,
  getOrCreateSession,
  loadRawComponents,
  loadScopeComponents,
  openPipelineDb,
} from '../src/persistence/src/session/repositories/db.js';
import { publishCapturedExtraction, readSavedSource } from './helpers/captured-extraction.js';
import { prepareExtractionSourceCompletion } from '../src/persistence/src/session/repositories/extraction-source-completion.js';
import {
  bindComponentSourceGraphs,
  expandRepresentationCandidates,
  prepareSourcePropertyModels,
  serializeRepresentationCandidates,
  sourceDefaultPathKey,
  sourceRevision,
} from '../src/persistence/src/session/repositories/representation-candidates.js';
import {
  capturedSourceTypeGraphFiles,
  loadPropSourceGraph,
} from '../src/persistence/src/session/repositories/source-type-graphs.js';

const directories: string[] = [];
const databases: ReturnType<typeof openPipelineDb>[] = [];
afterEach(() => {
  databases.splice(0).forEach((db) => db.close());
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});
const valueType = `type Value = boolean | 'true' | 'false';`;
const conditional = `${valueType}
function Receiver(props: { input: Value }) { return <span aria-atomic={props.input} />; }
export function Surface(props: { input: Value; gate: boolean }) {
  return props.gate ? <Receiver input={props.input} /> : null;
}`;

async function fixture(code: string) {
  const root = mkdtempSync(join(tmpdir(), 'source-use-evidence-'));
  directories.push(root);
  const path = join(root, 'Surface.tsx');
  writeFileSync(path, code);
  const extraction = await extractReactComponents([path], undefined, { projectRoot: root });
  return extraction.components.find((component) => component.name === 'Surface')!;
}

async function storedFixture(code: string) {
  const root = mkdtempSync(join(tmpdir(), 'source-use-evidence-'));
  directories.push(root);
  const path = join(root, 'Surface.tsx');
  writeFileSync(path, code);
  const extraction = await extractReactComponents([path], undefined, { projectRoot: root });
  const capture = await captureSourceEvidence({
    projectRoot: root,
    filePaths: [path],
    inventory: extraction.sourceInventory,
    compilerSources: extraction.compilerSources,
  });
  const db = openPipelineDb(join(root, 'pipeline.db'));
  databases.push(db);
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const handle = publishCapturedExtraction(db, {
    sessionId,
    stepId: createStep(db, sessionId, 'analyze extract', {}),
    components: extraction.components,
    capture,
  });
  const bound = prepareExtractionSourceCompletion(
    { components: extraction.components, observations: { rejected: [] } },
    { kind: 'capture', capture },
  ).components.find((component) => component.name === 'Surface')!;
  const { component_id } = loadRawComponents(db, sessionId).find((component) => component.name === 'Surface')!;
  return { db, sessionId, handle, saved: { ...bound, component_id } };
}

function outputWitness(component: RawComponentDefinition) {
  return component.componentFacts!.sourceObservations!.inputOutput!.witnesses.find(
    (witness) =>
      witness.inputName === 'input' && witness.kind === 'intrinsic-attribute' && witness.context === 'returned',
  )!;
}

function judgmentFor(component: RawComponentDefinition, reference: string) {
  const model = prepareSourcePropertyModels(component).model('input')!;
  const union = model.source.graph.nodes.find((node) => node.kind === 'union')!;
  const members = union.alternatives!.map((id) => model.source.graph.nodes.find((node) => node.id === id)!);
  const booleans = members.filter((node) => node.kind === 'boolean');
  const judgment = {
    sourceNodeId: union.id,
    editableNodeId: booleans[0]!.id,
    applicationNodeIds: [],
    equivalentAlternatives: members
      .filter((node) => node.kind === 'string')
      .map((node) => ({
        nodeId: node.id,
        editableNodeId: booleans.find(
          (boolean) => String(boolean.domain.declaredValues[0]) === node.domain.declaredValues[0],
        )!.id,
      })),
    sourceUseRefs: [reference],
    reason: 'Matching Boolean and literal text spellings are treated equivalently by the consumer.',
  };
  const call: ClassifiedPropertyCall = {
    tool: 'classify_prop',
    prop: 'input',
    cdf_type: 'boolean',
    cdf_category: 'design',
    values: [false, true],
    union_authoring: [judgment],
    source_revision: model.identity.sourceRevision,
    source_node_id: model.identity.nodeId,
  };
  return { model, judgment, call };
}

function expectRejectedUse(component: RawComponentDefinition, reference: string) {
  const { model, judgment } = judgmentFor(component, reference);
  expect(model.source.useEvidence).toContainEqual({ reference, status: 'unresolved' });
  expect(validateUnionAuthoringSource([judgment], model)).toContainEqual({
    path: '/union_authoring/sourceUseRefs',
    message: 'Authoring selection requires current positive consumer evidence',
  });
}

it.each([
  `function Receiver(props: { input: Value }) { return <aside />; }
   export function Surface(props: { input: Value }) { return <Receiver input={props.input} />; }`,
  `export function Surface(props: { input: Value }) { return props.input ? 'a' : 'b'; }`,
  `export function Surface(props: { input: Value }) { if (props.input) return 'a'; return 'b'; }`,
])('keeps guard and delegated-input observations separate from output use: %s', async (body) => {
  const component = await fixture(`${valueType}${body}`);
  const flow = component.componentFacts!.sourceObservations!.inputOutput!;
  expect(flow.summaries.find((summary) => summary.inputName === 'input')).toMatchObject({
    state: 'absent',
    witnessIds: [],
  });
  const witness = flow.witnesses.find((item) => item.inputName === 'input')!;
  expectRejectedUse(component, witness.id);
});

it.each(['corrupt', 'unsupported', 'unknown-legacy'] as const)(
  'withholds output-use promotion when saved component evidence status is %s',
  async (status) => {
    const component = await fixture(conditional);
    component.componentEvidenceReadStatus = status;
    expectRejectedUse(component, outputWitness(component).id);
  },
);

it.each(['obsolete-version', 'missing-summary-member'] as const)(
  'withholds canonical inadmissible flow records: %s',
  async (mode) => {
    const component = await fixture(conditional);
    const witness = outputWitness(component);
    const flow = component.componentFacts!.sourceObservations!.inputOutput!;
    if (mode === 'obsolete-version') Object.assign(flow, { schemaVersion: 1 });
    else flow.summaries.find((summary) => summary.inputName === 'input')!.witnessIds = [];
    expectRejectedUse(component, witness.id);
  },
);

it('preserves admitted conditional output use in extracted evidence', async () => {
  const component = await fixture(conditional);
  const snapshot = JSON.stringify(component);
  const witness = outputWitness(component);
  const { model, judgment } = judgmentFor(component, witness.id);
  expect(witness.conditions).toContainEqual(expect.objectContaining({ expression: 'props.gate', branch: 'truthy' }));
  expect(model.source.useEvidence).toContainEqual({ reference: witness.id, status: 'output-flow-found' });
  expect(validateUnionAuthoringSource([judgment], model)).toEqual([]);
  expect(JSON.stringify(component)).toBe(snapshot);
});

it('preserves a known conditional positive beside unrelated open receiver output', async () => {
  const component = await fixture(`${valueType}
  declare function Unavailable(): unknown;
  export function Surface(props: { input: Value; gate: boolean }) {
    return <section>{props.gate ? <span aria-atomic={props.input} /> : null}<Unavailable /></section>;
  }`);
  const flow = component.componentFacts!.sourceObservations!.inputOutput!;
  const witness = outputWitness(component);
  expect(flow.coverage).toBe('partial');
  expect(flow.summaries.find((summary) => summary.inputName === 'input')?.state).toBe('positive');
  expect(prepareSourcePropertyModels(component).model('input')!.source.useEvidence).toContainEqual({
    reference: witness.id,
    status: 'output-flow-found',
  });
});

function storedCandidates(
  db: ReturnType<typeof openPipelineDb>,
  sessionId: string,
  saved: RawComponentDefinition & { component_id: string },
  handle: Parameters<typeof readSavedSource>[2],
) {
  const files = capturedSourceTypeGraphFiles(readSavedSource(db, sessionId, handle).capture.files);
  const rows = db
    .prepare(
      'SELECT name, representation_candidates_json, source_defaults_json FROM raw_props WHERE session_id = ? AND component_id = ?',
    )
    .all(sessionId, saved.component_id) as Array<{
    name: string;
    representation_candidates_json: string | null;
    source_defaults_json: string | null;
  }>;
  const models = prepareSourcePropertyModels(bindComponentSourceGraphs(saved, files.bindLocation), saved.component_id);
  return rows.map((row) => {
    const stored = JSON.parse(row.representation_candidates_json!);
    const defaults = row.source_defaults_json === null ? null : JSON.parse(row.source_defaults_json);
    const graph = loadPropSourceGraph(db, sessionId, saved.component_id, row.name, files)!;
    return {
      name: row.name,
      stored,
      defaults,
      graph,
      expanded: expandRepresentationCandidates(stored, defaults, saved.component_id, row.name, graph),
      extracted: prepareAnalysisRepresentationCandidates(models.model(row.name)!),
    };
  });
}

it('stores representation candidates at extraction equal to on-demand derivation from the saved component', async () => {
  const { db, sessionId, saved, handle } = await storedFixture(conditional);
  const rows = storedCandidates(db, sessionId, saved as RawComponentDefinition & { component_id: string }, handle);
  expect(rows.map(({ name }) => name).sort()).toEqual(['gate', 'input']);
  for (const { stored, defaults, graph, expanded, extracted } of rows) {
    expect(Object.keys(stored).sort()).toEqual(['candidateSetHash', 'candidates']);
    expect(stored.candidates.every((candidate: object) => Object.keys(candidate).sort().join() === 'id,strategy')).toBe(
      true,
    );
    expect(defaults).toBeNull();
    expect(sourceRevision(graph)).toBe(extracted.identity.sourceRevision);
    expect(expanded).toEqual(extracted);
  }
});

it('stores a model candidate only for a record a native record cannot hold', async () => {
  const { db, sessionId, saved, handle } = await storedFixture(`
export function Surface(props: {
  flat: { label: string; count: number };
  nested: { label: string; detail: { flag: boolean } };
  rows: Array<{ label: string }>;
}) { return <span>{props.flat.label}{props.nested.label}{props.rows.length}</span>; }`);
  const rows = storedCandidates(db, sessionId, saved as RawComponentDefinition & { component_id: string }, handle);
  const strategies = Object.fromEntries(
    rows.map(({ name, stored }) => [
      name,
      stored.candidates.map((candidate: { strategy: string }) => candidate.strategy),
    ]),
  );
  expect(strategies).toEqual({ flat: ['native'], nested: ['component-model'], rows: ['native'] });
  for (const { expanded, extracted } of rows) expect(expanded).toEqual(extracted);
  expect(loadScopeComponents(db, sessionId).map(({ name, models }) => ({ name, models }))).toEqual([
    { name: 'Surface', models: [{ property: 'nested', name: 'Surface.nested' }] },
  ]);
});

it('stores the source revision only when the stored graph cannot rebuild it', () => {
  const graph = {
    nodes: [
      {
        declarations: [{ canonicalPath: '/a.ts', textHash: 'h1' }],
        fields: [{ declarations: [{ canonicalPath: '/b.ts', textHash: 'h2' }] }],
      },
    ],
  };
  expect(sourceRevision(graph)).toBe('/a.ts:h1|/b.ts:h2');
  expect(sourceRevision(graph, [{ canonicalPath: '/a.ts', textHash: 'h1' }])).toBe(sourceRevision(graph));
  expect(sourceRevision(graph, [{ canonicalPath: '/c.ts', textHash: 'h3' }])).toBe('/a.ts:h1|/b.ts:h2|/c.ts:h3');
});

it('keeps a source revision that names declarations outside the graph', async () => {
  const { db, sessionId, saved, handle } = await storedFixture(conditional);
  const files = capturedSourceTypeGraphFiles(readSavedSource(db, sessionId, handle).capture.files);
  const outside = {
    fileId: null,
    canonicalPath: '/elsewhere.ts',
    textHash: 'other',
    startLine: 1,
    endLine: 1,
    binding: 'unverified' as const,
  };
  const component = {
    ...saved,
    sourceCandidates: saved.sourceCandidates!.map((candidate) =>
      candidate.name === 'input'
        ? { ...candidate, facts: { ...candidate.facts!, declarations: [...candidate.facts!.declarations, outside] } }
        : candidate,
    ),
  };
  const stored = serializeRepresentationCandidates(component, saved.component_id, undefined, files.bindLocation);
  const input = JSON.parse(stored.get('input')!.candidates!);
  const gate = JSON.parse(stored.get('gate')!.candidates!);
  expect(input.sourceRevision).toContain('/elsewhere.ts:other');
  expect(gate).not.toHaveProperty('sourceRevision');
  const graph = loadPropSourceGraph(db, sessionId, saved.component_id, 'input', files)!;
  const model = prepareSourcePropertyModels(
    bindComponentSourceGraphs(component, files.bindLocation),
    saved.component_id,
  ).model('input')!;
  expect(expandRepresentationCandidates(input, null, saved.component_id, 'input', graph)).toEqual(
    prepareAnalysisRepresentationCandidates(model),
  );
});

it('takes the root default from the prop model, not a later same-named candidate', async () => {
  const { saved } = await storedFixture(conditional);
  const input = saved.sourceCandidates!.find((candidate) => candidate.name === 'input')!;
  const component = {
    ...saved,
    sourceCandidates: [
      ...saved.sourceCandidates!,
      {
        ...input,
        facts: {
          ...input.facts!,
          sourceGraph: undefined,
          sourceDefault: { expression: 'true', location: null, state: 'value' as const, value: true },
        },
      },
    ],
  };
  expect(serializeRepresentationCandidates(component, saved.component_id).get('input')).not.toHaveProperty('defaults');
});

it('stores per-node source defaults once and restores every default intent on read', async () => {
  const { db, sessionId, saved, handle } = await storedFixture(`type Options = { size: 'sm' | 'md'; label?: string };
export function Surface({ tone = 'info', options = { size: 'md' }, plain }: { tone?: 'info' | 'warn'; options?: Options; plain?: string }) {
  return <span data-tone={tone} data-size={options.size}>{plain}</span>;
}`);
  const rows = storedCandidates(db, sessionId, saved as RawComponentDefinition & { component_id: string }, handle);
  const byName = new Map(rows.map((row) => [row.name, row]));
  expect(byName.get('plain')!.defaults).toBeNull();
  expect(byName.get('tone')!.defaults).toEqual({
    state: 'value',
    value: 'info',
    reason: null,
    paths: [sourceDefaultPathKey([{ kind: 'union', key: 0 }])],
  });
  expect(byName.get('options')!.defaults).toMatchObject({
    state: 'value',
    value: { size: 'md' },
    paths: [
      sourceDefaultPathKey([{ kind: 'field', key: 'size' }]),
      sourceDefaultPathKey([
        { kind: 'field', key: 'size' },
        { kind: 'union', key: 1 },
      ]),
    ],
  });
  expect(sourceDefaultPathKey([{ kind: 'field', key: 'size' }])).toBe(
    sourceDefaultPathKey([{ key: 'size', kind: 'field' } as { kind: 'field'; key: string }]),
  );
  for (const { name, expanded, extracted } of rows) {
    expect(expanded).toEqual(extracted);
    if (name !== 'plain')
      expect(expanded.logicalGraph!.nodes.filter((node) => node.defaultIntent).length).toBeGreaterThan(0);
  }
});
