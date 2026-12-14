import { describe, it, expect } from 'vitest';
import {
  buildCycleUnits,
  computeCycleAwareAcceptCascade,
  computeCycleAwareRejectCascade,
} from '../../../../src/tui/import/steps/07-scope-gate/graph/scope-gate-cascade.js';
import type { ComponentGraphNode } from '../../../../src/tui/import/steps/07-scope-gate/graph/composite-closure.js';
import { findSlotCycles } from '../../../../src/tui/import/steps/07-scope-gate/graph/cycle-detection.js';

function comp(name: string, slots: Array<[string, string[]]> = []): ComponentGraphNode {
  return {
    name,
    slots: slots.map(([slotName, allowed]) => ({ name: slotName, allowedComponents: allowed })),
  };
}

function unitsFor(graph: ComponentGraphNode[]): Map<string, Set<string>> {
  return buildCycleUnits(findSlotCycles(graph));
}

describe('buildCycleUnits', () => {
  it('collapses two cycles sharing a node into a single unit', () => {
    const graph = [
      comp('A', [['s', ['B']]]),
      comp('B', [
        ['sa', ['A']],
        ['sc', ['C']],
      ]),
      comp('C', [['s', ['B']]]),
    ];
    const units = unitsFor(graph);
    expect(units.get('A')).toEqual(new Set(['A', 'B', 'C']));
    expect(units.get('B')).toEqual(new Set(['A', 'B', 'C']));
    expect(units.get('C')).toEqual(new Set(['A', 'B', 'C']));
  });
});

describe('computeCycleAwareAcceptCascade', () => {
  it('accepts every non-cycle descendant of every cycle member (full closure)', () => {
    const graph = [
      comp('A', [
        ['cycle', ['B']],
        ['aux', ['Leaf1']],
      ]),
      comp('B', [
        ['cycle', ['A']],
        ['aux', ['Leaf2']],
      ]),
      comp('Leaf1'),
      comp('Leaf2'),
    ];
    const units = unitsFor(graph);
    expect([...computeCycleAwareAcceptCascade('A', graph, units)].sort()).toEqual(['A', 'B', 'Leaf1', 'Leaf2']);
  });

  it('traverses through nested composite → shared-interior → cycle', () => {
    const graph = [
      comp('Wrapper', [['s', ['SharedInterior']]]),
      comp('SharedInterior', [['s', ['InnerA']]]),
      comp('InnerA', [['s', ['InnerB']]]),
      comp('InnerB', [['s', ['InnerA']]]),
    ];
    const units = unitsFor(graph);
    expect([...computeCycleAwareAcceptCascade('Wrapper', graph, units)].sort()).toEqual([
      'InnerA',
      'InnerB',
      'SharedInterior',
      'Wrapper',
    ]);
  });
});

describe('computeCycleAwareRejectCascade', () => {
  it('rejects every member of the cycle + ancestors referencing any member', () => {
    const graph = [comp('Wrapper', [['s', ['A']]]), comp('A', [['s', ['B']]]), comp('B', [['s', ['A']]])];
    const units = unitsFor(graph);
    const { toReject } = computeCycleAwareRejectCascade('A', graph, units);
    expect([...toReject].sort()).toEqual(['A', 'B', 'Wrapper']);
  });

  it('rejects non-cycle ancestor alone; leaves cycle members untouched by reject', () => {
    const graph = [comp('Wrapper', [['s', ['A']]]), comp('A', [['s', ['B']]]), comp('B', [['s', ['A']]])];
    const units = unitsFor(graph);
    const { toReject, toDeselect } = computeCycleAwareRejectCascade('Wrapper', graph, units);
    expect(toReject).toEqual(new Set(['Wrapper']));
    expect([...toDeselect].sort()).toEqual(['A', 'B']);
  });
});
