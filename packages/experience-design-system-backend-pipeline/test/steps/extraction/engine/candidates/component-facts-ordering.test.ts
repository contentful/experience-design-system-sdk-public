import { Project, ts } from 'ts-morph';
import { describe, expect, it } from 'vitest';
import { compareCodeUnits } from '../../../../../src/steps/extraction/source-closure/compare.js';
import { collectSourceClosure } from '../../../../../src/steps/extraction/source-closure/source-adapter.js';
import { collectComponentSourceObservations } from '../../../../../src/steps/extraction/src/component-facts/collect-component-source-observations.js';
import { projectClosureFacts } from '../../../../../src/steps/extraction/src/component-facts/project-closure-facts.js';
import type { SourceFactLocation } from '../../../../../src/steps/extraction/src/candidates/types.js';
import type {
  ComponentSourceObservation,
  ComponentSourceObservationCollection,
} from '../../../../../src/steps/extraction/src/types/component-source-observations.js';

function expectCodeUnitOrder(values: readonly string[]): void {
  const ordered = [...new Set(values)];
  expect(ordered).toEqual([...ordered].sort(compareCodeUnits));
  expect([...ordered].sort((left, right) => left.localeCompare(right))).not.toEqual(ordered);
}

function callerSource(helper: string, component: string): string {
  return [
    "import { Panel } from './Panel';",
    `export function ${helper}(value: string) { return value; }`,
    `export function ${component}() { return null; }`,
    `export const usage = <Panel alpha="x" Beta="y" icon={<${component} />} />;`,
  ].join('\n');
}

function collectPanel(): ComponentSourceObservationCollection {
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: { strict: true, jsx: ts.JsxEmit.Preserve },
  });
  project.createSourceFile('/virtual/a.tsx', callerSource('lower', 'Lower'));
  project.createSourceFile('/virtual/B.tsx', callerSource('upper', 'Upper'));
  const panel = project.createSourceFile(
    '/virtual/Panel.tsx',
    [
      "import { lower } from './a';",
      "import { upper } from './B';",
      'export function Panel(props: { alpha: string; Beta: string; icon?: unknown; zeta?: string; éclair?: string }) {',
      '  missing();',
      '  return lower(props.alpha) + upper(props.Beta);',
      '}',
    ].join('\n'),
  );
  return collectComponentSourceObservations(panel.getFunctions()[0]!, {
    selectedSourcePaths: ['/virtual/Panel.tsx'],
    repositoryRoot: '/virtual',
  });
}

function location(startOffset: number, endOffset: number): SourceFactLocation {
  return {
    fileId: null,
    canonicalPath: '/virtual/Panel.tsx',
    textHash: 'hash',
    startLine: 1,
    endLine: 1,
    startOffset,
    endOffset,
    binding: 'unverified',
  };
}

function unresolvedCall(id: string, site: SourceFactLocation, owner: SourceFactLocation): ComponentSourceObservation {
  return {
    id,
    kind: 'call',
    expression: 'missing()',
    location: site,
    certainty: 'unknown',
    context: {
      lexicalDeclaration: owner,
      execution: 'component-body',
      conditions: [],
    },
    subject: null,
    operands: [
      {
        role: 'callee',
        index: null,
        expression: 'missing',
        location: site,
        symbol: null,
        inputPath: null,
      },
    ],
  };
}

describe('component facts ordering', () => {
  it('orders collected observations, inputs and references by code unit rather than locale', () => {
    const collection = collectPanel();
    expectCodeUnitOrder(collection.observations.map((observation) => observation.location.canonicalPath!));
    expectCodeUnitOrder(collection.omissions.map((omission) => omission.location!.canonicalPath!));
    expectCodeUnitOrder(collection.inputOutput!.inputs.map((input) => input.name));
    const references = collection.referenceIndex!;
    expectCodeUnitOrder(references.files.map((file) => file.location.canonicalPath!));
    expectCodeUnitOrder(references.references.map((reference) => reference.location.canonicalPath!));
    expectCodeUnitOrder(references.summaries.map((summary) => summary.inputName));
    const icon = references.summaries.find((summary) => summary.inputName === 'icon')!;
    expectCodeUnitOrder(icon.components.map((component) => component.declarationId));
  });

  it('orders closure reads, summary facts and projected summaries by code unit rather than locale', () => {
    const collection = collectPanel();
    const closure = collectSourceClosure(collection);
    expectCodeUnitOrder(closure.reads.map((read) => read.nodeId));
    const root = closure.summaries.find((summary) => summary.nodeId === closure.rootId)!;
    expectCodeUnitOrder(root.facts.map((fact) => fact.observationId.split(':')[0]!));
    const projection = projectClosureFacts({
      schemaVersion: 1,
      sourceObservations: collection,
      sourceClosure: closure,
    });
    expect(projection?.status).toBe('available');
    expect(projection!.summaries[0]!.nodeId).toBe(closure.rootId);
    expectCodeUnitOrder(projection!.summaries.slice(1).map((summary) => summary.nodeId));
  });

  it('orders closure ends by code unit rather than locale', () => {
    const owner = location(0, 400);
    const first = location(17, 26);
    const second = location(170, 179);
    const collection: ComponentSourceObservationCollection = {
      schemaVersion: 1,
      componentDeclarationId: '/virtual/Panel.tsx:hash:0:400',
      selectedSourcePaths: ['/virtual/Panel.tsx'],
      repositoryRoot: '/virtual',
      observations: [
        unresolvedCall('/virtual/Panel.tsx:hash:17:26:call', first, owner),
        unresolvedCall('/virtual/Panel.tsx:hash:170:179:call', second, owner),
      ],
      coverage: 'complete-within-declared-bound',
      limits: {
        maxNodes: 10,
        maxDepth: 10,
        maxReferences: 10,
        maxDeclarations: 10,
        maxSignatures: 10,
        maxObservations: 10,
        maxManifestReads: 10,
      },
      used: {
        maxNodes: 0,
        maxDepth: 0,
        maxReferences: 0,
        maxDeclarations: 0,
        maxSignatures: 0,
        maxObservations: 0,
        maxManifestReads: 0,
      },
      omissions: [],
    };
    const closure = collectSourceClosure(collection);
    expect(closure.nodes).toHaveLength(1);
    expectCodeUnitOrder(closure.nodes[0]!.ends.map((end) => JSON.stringify(end)));
  });
});
