import { describe, it, expect } from 'vitest';
import {
  findSlotCycles,
  type ComponentSlotInfo,
  type SlotCycle,
} from '../../../../src/tui/import/steps/07-scope-gate/graph/cycle-detection.js';

function comp(name: string, slots: Array<[string, string[]]>): ComponentSlotInfo {
  return {
    name,
    slots: slots.map(([slotName, allowed]) => ({ name: slotName, allowedComponents: allowed })),
  };
}

function normalizeCyclePath(cycle: SlotCycle): string {
  const nodes = cycle.path.slice(0, -1); // drop repeated last element
  if (nodes.length === 0) return '';
  let minIdx = 0;
  for (let i = 1; i < nodes.length; i += 1) {
    if (nodes[i] < nodes[minIdx]) minIdx = i;
  }
  const rotated = [...nodes.slice(minIdx), ...nodes.slice(0, minIdx)];
  return rotated.join('>');
}

describe('findSlotCycles', () => {
  it('returns empty when no cycles exist', () => {
    const components = [
      comp('CardA', [['header', ['CardB']]]),
      comp('CardB', [['body', ['Heading']]]),
      comp('Heading', []),
    ];
    expect(findSlotCycles(components)).toEqual([]);
  });

  it('detects a simple 2-cycle', () => {
    const components = [comp('CardA', [['header', ['CardB']]]), comp('CardB', [['footer', ['CardA']]])];
    const cycles = findSlotCycles(components);
    expect(cycles).toHaveLength(1);
    expect(normalizeCyclePath(cycles[0])).toBe('CardA>CardB');
    expect(cycles[0].edges).toHaveLength(2);
    expect(cycles[0].edges.map((e) => e.slotName).sort()).toEqual(['footer', 'header']);
  });

  it('detects two independent cycles', () => {
    const components = [
      comp('A', [['s', ['B']]]),
      comp('B', [['s', ['A']]]),
      comp('X', [['s', ['Y']]]),
      comp('Y', [['s', ['X']]]),
    ];
    const cycles = findSlotCycles(components);
    expect(cycles).toHaveLength(2);
    const norms = cycles.map(normalizeCyclePath).sort();
    expect(norms).toEqual(['A>B', 'X>Y']);
  });

  it('detects nested cycles sharing an edge', () => {
    const components = [
      comp('A', [['s1', ['B']]]),
      comp('B', [['s1', ['C']]]),
      comp('C', [
        ['s1', ['A']],
        ['s2', ['B']],
      ]),
    ];
    const cycles = findSlotCycles(components);
    const norms = cycles.map(normalizeCyclePath).sort();
    expect(norms).toContain('A>B>C');
    expect(norms).toContain('B>C');
    expect(cycles).toHaveLength(2);
  });

  it('detects a self-loop as a degenerate cycle', () => {
    const components = [comp('Self', [['inner', ['Self']]])];
    const cycles = findSlotCycles(components);
    expect(cycles).toHaveLength(1);
    expect(cycles[0].path).toEqual(['Self', 'Self']);
    expect(cycles[0].edges).toEqual([{ fromComponent: 'Self', slotName: 'inner', toComponent: 'Self' }]);
  });
});
