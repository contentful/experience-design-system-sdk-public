import { expect, it } from 'vitest';
import { normalizeClassificationCalls } from '../src/property-contract/decision-protocol.js';

it('names every unknown key on a rejected decision', () => {
  expect(
    normalizeClassificationCalls([{ tool: 'exclude_prop', prop: 'onClick', reason: 'Callback', why: 'x', note: 'y' }]),
  ).toEqual({ calls: [], warnings: ['decision 1: property:onClick: Unknown decision field: why, note'] });
});

it('accepts a decision whose keys all belong to its tool', () => {
  expect(normalizeClassificationCalls([{ tool: 'exclude_prop', prop: 'onClick', reason: 'Callback' }])).toEqual({
    calls: [{ tool: 'exclude_prop', prop: 'onClick', reason: 'Callback' }],
    warnings: [],
  });
});

const modelSelection = {
  tool: 'classify_prop',
  prop: 'cta',
  cdf_category: 'content',
  representation_selection: { strategy: 'component-model', candidateId: 'candidate-1' },
  description: 'Call to action',
  reason: 'The saved model holds the nested link.',
};

it('accepts a model selection by candidate id alone', () => {
  expect(normalizeClassificationCalls([modelSelection])).toEqual({ calls: [modelSelection], warnings: [] });
});

it('rejects a model selection that also selects a native definition', () => {
  expect(normalizeClassificationCalls([{ ...modelSelection, cdf_type: 'record' }]).warnings).toEqual([
    'decision 1: property:cta: Model selection cannot also select a native property definition',
  ]);
});

it('rejects a model selection without a reason', () => {
  const { reason: _reason, ...unexplained } = modelSelection;
  expect(normalizeClassificationCalls([unexplained]).warnings).toEqual([
    'decision 1: property:cta: Model selection requires a source-grounded reason',
  ]);
});
