import { expect, it } from 'vitest';
import type { PropertyModel, SourceGraphNode } from '../src/property-contract/property-model.js';
import { deriveEditableRepresentationPlans } from '../src/property-contract/representation-plan.js';

const node = (id: string, kind: string, extras: Partial<SourceGraphNode> = {}): SourceGraphNode => ({
  id,
  kind,
  keyPath: ['card'],
  typeText: kind,
  required: true,
  nullable: false,
  undefinable: false,
  domain: { openness: 'open', declaredValues: [], provenance: 'compiler' },
  coverage: 'complete-within-declared-bound',
  reason: null,
  ...extras,
});

const single: SourceGraphNode['domain'] = { openness: 'closed', declaredValues: ['card'], provenance: 'compiler' };

function model(): PropertyModel {
  return {
    identity: { componentId: 'surface', propertyId: 'card', key: 'card', sourceRevision: 'revision', nodeId: 'root' },
    source: {
      typeText: "{ kind: 'card'; tone: 'card' | null; variant?: 'card'; label: string }",
      shape: null,
      observations: [],
      graph: {
        schemaVersion: 1,
        rootId: 'root',
        coverage: 'complete-within-declared-bound',
        omittedCount: 0,
        limits: { maxDepth: 10, maxNodes: 20, maxFields: 10 },
        nodes: [
          node('root', 'record', {
            fields: [
              { key: 'kind', nodeId: 'kind', required: true },
              { key: 'tone', nodeId: 'tone', required: true },
              { key: 'variant', nodeId: 'variant', required: false },
              { key: 'label', nodeId: 'label', required: true },
            ],
          }),
          node('kind', 'string', { domain: single }),
          node('tone', 'string', { domain: single, nullable: true }),
          node('variant', 'string', { domain: single, required: false, undefinable: true }),
          node('label', 'string'),
        ],
      },
    },
    category: 'content',
    defaultIntent: { action: 'absent' },
  };
}

const modelPlan = (edits?: Record<string, unknown>) =>
  deriveEditableRepresentationPlans(model(), edits ? { modelEdits: edits as never } : {}).find(
    (plan) => plan.kind === 'component-model',
  )!;

it('hides a required single-value field with no exploration input and keeps nullable or optional ones', () => {
  const plan = modelPlan();
  const [generated] = plan.models;
  expect(Object.keys(generated!.entry.$properties).sort()).toEqual(['label', 'tone', 'variant']);
  expect(plan.mappings.find((mapping) => mapping.sourceNodeId === 'kind')).toMatchObject({
    disposition: 'reconstruction',
    reconstruction: { kind: 'fixed-value', value: 'card' },
  });
  expect(plan.requirements).toContainEqual({
    path: '/' + generated!.key,
    capability: 'intrinsic-field-reconstruction',
  });
});

it('accepts a category edit and refuses any other structural change', () => {
  const [generated] = modelPlan().models;
  const entry = structuredClone(generated!.entry);
  delete entry.$model;
  entry.$properties.label!.$category = 'design';
  expect(modelPlan({ [generated!.key]: entry }).models[0]!.entry.$properties.label!.$category).toBe('design');
  entry.$properties.label!.$required = false;
  expect(() => modelPlan({ [generated!.key]: entry })).toThrow(
    'Edited model field violates source type or requiredness',
  );
});
