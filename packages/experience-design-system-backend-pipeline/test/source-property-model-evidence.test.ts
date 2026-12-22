import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { validateUnionAuthoringSource, type ClassifiedPropertyCall } from '@contentful/experience-design-system-types';
import { extractReactComponents } from '../src/steps/extraction/src/framework-adapters/react/extractor.js';
import type { RawComponentDefinition } from '../src/steps/extraction/src/types/component.js';
import { sourcePropertyModel } from '../src/steps/generation/src/services/property/source-property-model.js';

const directories: string[] = [];
afterEach(() => {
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

function outputWitness(component: RawComponentDefinition) {
  return component.componentFacts!.sourceObservations!.inputOutput!.witnesses.find(
    (witness) =>
      witness.inputName === 'input' && witness.kind === 'intrinsic-attribute' && witness.context === 'returned',
  )!;
}

function judgmentFor(component: RawComponentDefinition, reference: string) {
  const model = sourcePropertyModel(component, 'input')!;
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
  expect(sourcePropertyModel(component, 'input')!.source.useEvidence).toContainEqual({
    reference: witness.id,
    status: 'output-flow-found',
  });
});
