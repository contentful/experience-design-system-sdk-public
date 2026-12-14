import { describe, it, expect } from 'vitest';
import { computeCycleAutoRejectTargets } from '../../../src/tui/import/steps/09-review/graph/cycle-auto-reject.js';
import type { ComponentGraphNode } from '../../../src/tui/import/steps/07-scope-gate/graph/composite-closure.js';

describe('computeCycleAutoRejectTargets', () => {
  it('returns the cycle participant and its ancestors', () => {
    const graph: ComponentGraphNode[] = [
      {
        name: 'A',
        slots: [{ name: 'default', allowedComponents: ['B'] }],
      },
      {
        name: 'B',
        slots: [],
      },
    ];
    const slotCycles = [{ path: ['B', 'A', 'B'] }];
    const result = computeCycleAutoRejectTargets(slotCycles, graph);
    expect(result).toBeInstanceOf(Set);
    expect(result.has('B')).toBe(true);
    expect(result.has('A')).toBe(true);
  });
});
