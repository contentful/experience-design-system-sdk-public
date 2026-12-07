import { performance } from 'node:perf_hooks';
import { afterEach, expect, it, vi } from 'vitest';
import type { RawComponentDefinition } from '../src/steps/extraction/src/types/component.js';
import * as factsValidation from '../src/persistence/src/session/repositories/component-facts-validation.js';
import {
  prepareSourcePropertyModels,
  sourcePropertyModel,
} from '../src/steps/generation/src/services/property/source-property-model.js';

function owner(count = 8): RawComponentDefinition & { component_id: string } {
  const location = {
    fileId: 'source',
    canonicalPath: '/example/Surface.tsx',
    textHash: 'source-revision',
    startLine: 1,
    endLine: 1,
    binding: 'verified' as const,
  };
  const names = Array.from({ length: count }, (_, index) => `value${index}`);
  const limits = {
    maxNodes: 1000,
    maxDepth: 1000,
    maxReferences: 1000,
    maxDeclarations: 1000,
    maxSignatures: 1000,
    maxObservations: 1000,
    maxManifestReads: 1000,
  };
  return {
    name: 'Surface',
    source: '/example/Surface.tsx',
    component_id: 'surface',
    framework: 'react',
    props: names.map((name) => ({ name, type: 'boolean', required: true })),
    slots: [],
    componentEvidenceReadStatus: 'available',
    componentFacts: {
      schemaVersion: 2,
      sourceObservations: {
        schemaVersion: 1,
        componentDeclarationId: 'surface-declaration',
        selectedSourcePaths: [],
        repositoryRoot: '/example',
        observations: [],
        coverage: 'complete-within-declared-bound',
        limits,
        used: { ...limits, maxObservations: 0 },
        omissions: [],
        inputOutput: {
          schemaVersion: 2,
          semantics: 'bounded-source-dependencies',
          componentDeclarationId: 'surface-declaration',
          coverage: 'complete-within-declared-bound',
          inputs: names.map((name) => ({
            name,
            rootSymbolId: name,
            declaration: location,
            parameterIndex: 0,
            inputPath: [name],
          })),
          witnesses: names.map((name) => ({
            id: `witness-${name}`,
            inputName: name,
            inputPath: [name],
            rootSymbolId: name,
            kind: 'returned-value',
            context: 'returned',
            location,
            destination: null,
            enclosing: [],
            via: [],
            conditions: [],
            strength: 'exact',
            reasons: [],
          })),
          summaries: names.map((name) => ({
            inputName: name,
            state: 'positive',
            scope: 'component-return',
            witnessIds: [`witness-${name}`],
            reasons: [],
          })),
          omissions: [],
          used: { nodes: count, maxDepth: 1, witnesses: count },
        },
      },
    },
    sourceCandidates: names.map((name) => ({
      name,
      keyPath: [name],
      evidenceKinds: ['declaration'],
      type: 'boolean',
      declaredRequired: true,
      sourceDefault: null,
      origin: 'own',
      observations: [],
      projection: { kind: 'prop', reason: null },
      facts: {
        origin: 'own',
        resolvedKind: 'boolean',
        certainty: 'certain',
        ambiguityReason: null,
        declarations: [location],
        sourceTypeText: 'boolean',
        domain: { observedLiterals: [], openness: 'closed' },
        declaredRequired: true,
        sourceDefault: null,
        advisoryShape: null,
        shapeNotes: [],
        requiredFieldDropped: null,
        sourceGraph: {
          schemaVersion: 1,
          rootId: name,
          nodes: [
            {
              id: name,
              keyPath: [name],
              kind: 'boolean',
              typeText: 'boolean',
              required: true,
              declarations: [location],
              domain: { openness: 'closed', declaredValues: [false, true], provenance: 'compiler' },
              coverage: 'complete-within-declared-bound',
              reason: null,
            },
          ],
          coverage: 'complete-within-declared-bound',
          limits: { maxDepth: 8, maxNodes: 100, maxFields: 100 },
          omittedCount: 0,
        },
      },
    })),
  };
}
afterEach(() => vi.restoreAllMocks());

it('builds every property from one admitted owner read and reuses immutable models across reviews', () => {
  const component = owner();
  expect(factsValidation.readComponentFacts(component.componentFacts).status).toBe('available');
  const originals = component.sourceCandidates!.map(({ name }) =>
    sourcePropertyModel(component, name, component.component_id),
  );
  const read = vi.spyOn(factsValidation, 'readComponentFacts');
  const prepared = prepareSourcePropertyModels(component, component.component_id);
  const firstReview = prepared.propertyNames.map((name) => prepared.model(name));
  const secondReview = prepared.propertyNames.map((name) => prepared.model(name));
  expect(firstReview).toEqual(originals);
  expect(secondReview).toEqual(originals);
  expect(read).toHaveBeenCalledTimes(1);
  expect(secondReview[0]).toBe(firstReview[0]);
  expect(() => {
    firstReview[0]!.source.useEvidence![0]!.status = 'unresolved';
  }).toThrow();
  expect(prepared.model('missing')).toBeUndefined();
});

it('does not retain mutable caller evidence or reuse stale positives in a new context', () => {
  const component = owner();
  const prepared = prepareSourcePropertyModels(component, component.component_id);
  const model = prepared.model('value0')!;
  component.componentFacts!.sourceObservations!.inputOutput!.witnesses[0]!.location.binding = 'changed';
  component.sourceCandidates![0]!.facts!.sourceGraph!.rootId = 'changed-node';
  component.sourceCandidates![0]!.facts!.declarations[0]!.textHash = 'new-revision';
  component.component_id = 'other-owner';
  const current = prepareSourcePropertyModels(component, component.component_id).model('value0')!;
  expect(model.source.useEvidence).toEqual([{ reference: 'witness-value0', status: 'output-flow-found' }]);
  expect(model.identity).toMatchObject({
    componentId: 'surface',
    nodeId: 'value0',
    sourceRevision: '/example/Surface.tsx:source-revision',
  });
  expect(current.source.useEvidence).toEqual([{ reference: 'witness-value0', status: 'unresolved' }]);
  expect(current.identity).toMatchObject({
    componentId: 'other-owner',
    nodeId: 'changed-node',
    sourceRevision: '/example/Surface.tsx:new-revision',
  });
});

it.each(['corrupt', 'unsupported', 'saved-status'] as const)(
  'preserves unresolved use for %s component evidence',
  (mode) => {
    const component = owner();
    if (mode === 'corrupt') component.componentFacts!.sourceObservations!.inputOutput!.summaries[0]!.witnessIds = [];
    if (mode === 'unsupported') Object.assign(component.componentFacts!, { schemaVersion: 99 });
    if (mode === 'saved-status') component.componentEvidenceReadStatus = 'unsupported';
    const prepared = prepareSourcePropertyModels(component, component.component_id);
    expect(prepared.model('value0')!.source.useEvidence).toEqual([
      { reference: 'witness-value0', status: 'unresolved' },
    ]);
    expect(prepared.model('value0')).toEqual(sourcePropertyModel(component, 'value0', component.component_id));
  },
);

it('records a generic large-owner before/after preparation benchmark', () => {
  const component = owner(180);
  const started = performance.now();
  const before = component.sourceCandidates!.map(({ name }) =>
    sourcePropertyModel(component, name, component.component_id),
  );
  const standaloneMs = performance.now() - started;
  const preparing = performance.now();
  const prepared = prepareSourcePropertyModels(component, component.component_id);
  const preparingMs = performance.now() - preparing;
  const reviewing = performance.now();
  const after = prepared.propertyNames.map((name) => prepared.model(name));
  const reuseMs = performance.now() - reviewing;
  expect(after).toEqual(before);
  console.log(JSON.stringify({ properties: before.length, standaloneMs, preparingMs, reuseMs }));
});
