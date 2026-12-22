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
  openPipelineDb,
} from '../src/persistence/src/session/repositories/db.js';
import { publishCapturedExtraction, readSavedSource } from './helpers/captured-extraction.js';
import {
  expandRepresentationCandidates,
  prepareSourcePropertyModels,
} from '../src/steps/generation/src/services/property/source-property-model.js';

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
  const fresh = extraction.components.find((component) => component.name === 'Surface')!;
  const db = openPipelineDb(join(root, 'pipeline.db'));
  databases.push(db);
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const handle = publishCapturedExtraction(db, {
    sessionId,
    stepId: createStep(db, sessionId, 'analyze extract', {}),
    components: extraction.components,
    scannedFiles: [path],
    capture: await captureSourceEvidence({
      projectRoot: root,
      filePaths: [path],
      inventory: extraction.sourceInventory,
      compilerSources: extraction.compilerSources,
    }),
  });
  const load = () => loadRawComponents(db, sessionId).find((component) => component.name === 'Surface')!;
  return { db, sessionId, handle, fresh, load, saved: load() };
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
  const { saved } = await fixture(`${valueType}${body}`);
  const flow = saved.componentFacts!.sourceObservations!.inputOutput!;
  expect(flow.summaries.find((summary) => summary.inputName === 'input')).toMatchObject({
    state: 'absent',
    witnessIds: [],
  });
  const witness = flow.witnesses.find((item) => item.inputName === 'input')!;
  expectRejectedUse(saved, witness.id);
});

it.each(['location', 'via', 'condition', 'destination', 'enclosing'] as const)(
  'rejects a stale saved %s endpoint despite complete bound property declarations',
  async (endpoint) => {
    const f = await fixture(conditional);
    const facts = structuredClone(f.saved.componentFacts!);
    const witness = outputWitness({ ...f.saved, componentFacts: facts });
    const location = {
      location: witness.location,
      via: witness.via[0]!,
      condition: witness.conditions[0]!.location,
      destination: witness.destination!.location,
      enclosing: witness.enclosing[0]!.location,
    }[endpoint];
    location.textHash = 'changed-captured-hash';
    f.db
      .prepare(
        'UPDATE raw_component_source_evidence SET component_facts_json = ? WHERE session_id = ? AND component_id = ?',
      )
      .run(JSON.stringify(facts), f.sessionId, f.saved.component_id);
    const saved = f.load();
    const rebound = outputWitness(saved);
    const originalFacts = JSON.stringify(saved.componentFacts);
    expect(() => readSavedSource(f.db, f.sessionId, f.handle)).not.toThrow();
    expect(saved.componentFacts!.sourceObservations!.inputOutput!.summaries).toContainEqual(
      expect.objectContaining({ inputName: 'input', state: 'open', reasons: ['saved-flow-binding-unavailable'] }),
    );
    expect(
      {
        location: rebound.location,
        via: rebound.via[0]!,
        condition: rebound.conditions[0]!.location,
        destination: rebound.destination!.location,
        enclosing: rebound.enclosing[0]!.location,
      }[endpoint].binding,
    ).toBe('changed');
    expectRejectedUse(saved, witness.id);
    expect(JSON.stringify(saved.componentFacts)).toBe(originalFacts);
  },
);

it.each(['corrupt', 'unsupported', 'unknown-legacy'] as const)(
  'withholds output-use promotion when saved component evidence status is %s',
  async (status) => {
    const { saved } = await fixture(conditional);
    saved.componentEvidenceReadStatus = status;
    expectRejectedUse(saved, outputWitness(saved).id);
  },
);

it.each(['obsolete-version', 'missing-summary-member'] as const)(
  'withholds canonical inadmissible flow records: %s',
  async (mode) => {
    const { saved } = await fixture(conditional);
    const witness = outputWitness(saved);
    const flow = saved.componentFacts!.sourceObservations!.inputOutput!;
    if (mode === 'obsolete-version') Object.assign(flow, { schemaVersion: 1 });
    else flow.summaries.find((summary) => summary.inputName === 'input')!.witnessIds = [];
    expectRejectedUse(saved, witness.id);
  },
);

it.each(['fresh', 'saved'] as const)('preserves admitted conditional output use in %s evidence', async (mode) => {
  const f = await fixture(conditional);
  const component = mode === 'fresh' ? f.fresh : f.saved;
  const snapshot = JSON.stringify(component);
  const witness = outputWitness(component);
  const { model, judgment } = judgmentFor(component, witness.id);
  expect(witness.conditions).toContainEqual(expect.objectContaining({ expression: 'props.gate', branch: 'truthy' }));
  expect(model.source.useEvidence).toContainEqual({ reference: witness.id, status: 'output-flow-found' });
  expect(validateUnionAuthoringSource([judgment], model)).toEqual([]);
  expect(JSON.stringify(component)).toBe(snapshot);
});

it('preserves a known conditional positive beside unrelated open receiver output', async () => {
  const { saved } = await fixture(`${valueType}
  declare function Unavailable(): unknown;
  export function Surface(props: { input: Value; gate: boolean }) {
    return <section>{props.gate ? <span aria-atomic={props.input} /> : null}<Unavailable /></section>;
  }`);
  const flow = saved.componentFacts!.sourceObservations!.inputOutput!;
  const witness = outputWitness(saved);
  expect(flow.coverage).toBe('partial');
  expect(flow.summaries.find((summary) => summary.inputName === 'input')?.state).toBe('positive');
  expect(prepareSourcePropertyModels(saved).model('input')!.source.useEvidence).toContainEqual({
    reference: witness.id,
    status: 'output-flow-found',
  });
});

it('stores representation candidates at extraction equal to on-demand derivation from the saved component', async () => {
  const { db, sessionId, saved } = await fixture(conditional);
  const models = prepareSourcePropertyModels(saved, saved.component_id);
  const rows = db
    .prepare('SELECT name, representation_candidates_json FROM raw_props WHERE session_id = ? AND component_id = ?')
    .all(sessionId, saved.component_id) as Array<{ name: string; representation_candidates_json: string | null }>;
  expect(rows.map(({ name }) => name).sort()).toEqual(['gate', 'input']);
  for (const { name, representation_candidates_json } of rows) {
    const stored = JSON.parse(representation_candidates_json!);
    expect(Object.keys(stored.identity).sort()).toEqual(['nodeId', 'sourceRevision']);
    expect(stored).not.toHaveProperty('selectedCandidateId');
    expect(stored.candidates.every((candidate: object) => !('requires' in candidate))).toBe(true);
    expect(expandRepresentationCandidates(stored, saved.component_id, name)).toEqual(
      prepareAnalysisRepresentationCandidates(models.model(name)!),
    );
  }
});
