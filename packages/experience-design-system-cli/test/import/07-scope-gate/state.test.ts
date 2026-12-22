import { describe, expect, it } from 'vitest';
import { buildScopeGraph } from '../../../src/tui/import/steps/07-scope-gate/graph/index.js';
import {
  partitionDecisions,
  reduceDecisions,
  type DecisionState,
} from '../../../src/tui/import/steps/07-scope-gate/state.js';
import type { ScopeComponent } from '../../../src/tui/import/steps/07-scope-gate/types.js';

const component = (
  name: string,
  slots: Array<{ name: string; allowedComponentIds: string[] }> = [],
  extra: Partial<ScopeComponent> = {},
): ScopeComponent => ({
  name,
  componentId: name,
  aiDecision: null,
  aiReason: null,
  needsReview: false,
  slots,
  ...extra,
});

const none = (): DecisionState => new Map();
const slot = (...allowed: string[]) => [{ name: 'children', allowedComponentIds: allowed }];

describe('accepting', () => {
  it('brings in what the component needs in its slots', () => {
    const components = [component('Card', slot('Button')), component('Button'), component('Other')];
    const next = reduceDecisions(none(), { type: 'accept', id: 'Card' }, components, buildScopeGraph(components));
    expect(next.get('Card')).toBe('accepted');
    expect(next.get('Button')).toBe('accepted');
    expect(next.has('Other')).toBe(false);
  });
});

describe('rejecting', () => {
  it('rejects the ancestors that need it and deselects what only it needed', () => {
    const components = [component('Card', slot('Button')), component('Button')];
    const graph = buildScopeGraph(components);
    const accepted = reduceDecisions(none(), { type: 'accept', id: 'Card' }, components, graph);
    const next = reduceDecisions(accepted, { type: 'reject', id: 'Button' }, components, graph);
    expect(next.get('Button')).toBe('rejected');
    expect(next.get('Card')).toBe('rejected');
  });
});

describe('toggle all', () => {
  const components = [component('A'), component('B'), component('X', slot('Y')), component('Y', slot('X'))];

  it('accepts everything outside a cycle, and the cycles they depend on', () => {
    const withCycleUser = [...components, component('Uses', slot('X'))];
    const next = reduceDecisions(none(), { type: 'toggle-all' }, withCycleUser, buildScopeGraph(withCycleUser));
    expect(next.get('A')).toBe('accepted');
    expect(next.get('B')).toBe('accepted');
    expect(next.get('Uses')).toBe('accepted');
    expect(next.get('X')).toBe('accepted');
    expect(next.get('Y')).toBe('accepted');
  });

  it('rejects everything outside a cycle once they are all accepted, and deselects accepted cycle members', () => {
    const graph = buildScopeGraph(components);
    const state: DecisionState = new Map([
      ['A', 'accepted'],
      ['B', 'accepted'],
      ['X', 'accepted'],
      ['Y', 'accepted'],
    ]);
    const next = reduceDecisions(state, { type: 'toggle-all' }, components, graph);
    expect(next.get('A')).toBe('rejected');
    expect(next.get('B')).toBe('rejected');
    expect(next.get('X')).toBe('undecided');
    expect(next.get('Y')).toBe('undecided');
  });
});

describe('partitionDecisions', () => {
  it('counts everything that is not accepted as rejected', () => {
    const components = [component('A'), component('B'), component('C')];
    const state: DecisionState = new Map([
      ['A', 'accepted'],
      ['B', 'undecided'],
    ]);
    expect(partitionDecisions(components, state)).toEqual({ accepted: ['A'], rejected: ['B', 'C'] });
  });
});

describe('two components that share a name', () => {
  const components = [
    component('Button', [], { componentId: 'button-primitive' }),
    component('Button', [], { componentId: 'button-legacy' }),
    component('Card', slot('button-legacy'), { componentId: 'card' }),
  ];
  const graph = buildScopeGraph(components);

  it('get their own decision', () => {
    const accepted = reduceDecisions(none(), { type: 'accept', id: 'button-primitive' }, components, graph);
    const next = reduceDecisions(accepted, { type: 'reject', id: 'button-legacy' }, components, graph);
    expect(next.get('button-primitive')).toBe('accepted');
    expect(next.get('button-legacy')).toBe('rejected');
    expect(partitionDecisions(components, next)).toEqual({
      accepted: ['button-primitive'],
      rejected: ['button-legacy', 'card'],
    });
  });

  it('cascade only along the edge to the component the slot links to', () => {
    const next = reduceDecisions(none(), { type: 'accept', id: 'card' }, components, graph);
    expect(next.get('button-legacy')).toBe('accepted');
    expect(next.has('button-primitive')).toBe(false);
  });
});
