import { describe, it, expect } from 'vitest';
import {
  findRoots,
  computeClosure,
  type ComponentGraphNode,
} from '../../../../src/tui/import/steps/07-scope-gate/graph/composite-closure.js';

function comp(name: string, slots: Array<[string, string[]]> = []): ComponentGraphNode {
  return {
    name,
    slots: slots.map(([slotName, allowed]) => ({ name: slotName, allowedComponents: allowed })),
  };
}

describe('findRoots', () => {
  it('returns only the top of a diamond', () => {
    const components = [
      comp('A', [
        ['s1', ['B']],
        ['s2', ['C']],
      ]),
      comp('B', [['x', ['D']]]),
      comp('C', [['y', ['D']]]),
      comp('D'),
    ];
    expect(findRoots(components)).toEqual(['A']);
  });
});

describe('computeClosure', () => {
  it('deduplicates diamond shape: shared dep with two parents at shortest depth', () => {
    const components = [
      comp('A', [
        ['s1', ['B']],
        ['s2', ['C']],
      ]),
      comp('B', [['x', ['D']]]),
      comp('C', [['y', ['D']]]),
      comp('D'),
    ];
    const closure = computeClosure('A', components);
    expect(closure.containsCycle).toBe(false);
    expect(closure.nodes.filter((n) => n.name === 'D')).toHaveLength(1);
    const d = closure.nodes.find((n) => n.name === 'D')!;
    expect(d.depth).toBe(2);
    expect(d.parents.sort()).toEqual(['B', 'C']);
    expect(d.path).toEqual(['A', 'B', 'D']);
  });

  it('flags a 2-cycle', () => {
    const components = [comp('A', [['s', ['B']]]), comp('B', [['s', ['A']]])];
    const closure = computeClosure('A', components);
    expect(closure.containsCycle).toBe(true);
    expect(closure.cyclePath).toBeDefined();
    expect(closure.cyclePath!.length).toBeGreaterThanOrEqual(3);
    const nodes = closure.cyclePath!.slice(0, -1);
    expect(new Set(nodes)).toEqual(new Set(['A', 'B']));
    expect(closure.cyclePath![0]).toBe(closure.cyclePath![closure.cyclePath!.length - 1]);
  });

  it('flags a self-loop', () => {
    const components = [comp('A', [['s', ['A']]])];
    const closure = computeClosure('A', components);
    expect(closure.containsCycle).toBe(true);
    expect(closure.cyclePath).toEqual(['A', 'A']);
  });

  it('includes all reachable nodes when root is outside the cycle (Wrapper1 topology)', () => {
    // Wrapper1 → SharedInterior → InnerA ↔ InnerB
    // Root is Wrapper1 which is NOT part of the cycle; cycle is downstream.
    const components = [
      comp('Wrapper1', [['s', ['SharedInterior']]]),
      comp('SharedInterior', [['s', ['InnerA']]]),
      comp('InnerA', [['s', ['InnerB']]]),
      comp('InnerB', [['s', ['InnerA']]]),
    ];
    const closure = computeClosure('Wrapper1', components);
    expect(closure.containsCycle).toBe(true);
    const names = new Set(closure.nodes.map((n) => n.name));
    expect(names).toEqual(new Set(['Wrapper1', 'SharedInterior', 'InnerA', 'InnerB']));
  });
});
