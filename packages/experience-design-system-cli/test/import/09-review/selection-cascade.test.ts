import { describe, it, expect } from 'vitest';
import {
  computeRejectCascade,
  computeAcceptCascade,
} from '../../../src/tui/import/steps/09-review/graph/selection-cascade.js';
import type { ComponentGraphNode } from '../../../src/tui/import/steps/07-scope-gate/graph/composite-closure.js';

function comp(name: string, slots: Array<[string, string[]]> = []): ComponentGraphNode {
  return {
    name,
    slots: slots.map(([slotName, allowed]) => ({ name: slotName, allowedComponents: allowed })),
  };
}

describe('computeRejectCascade', () => {
  it('bubbles up through diamond ancestry', () => {
    const components = [
      comp('Landing', [
        ['sections', ['Section']],
        ['hero', ['Card']],
      ]),
      comp('Section', [['items', ['Card']]]),
      comp('Card'),
    ];
    expect([...computeRejectCascade('Card', components)].sort()).toEqual(['Card', 'Landing', 'Section']);
  });

  it('terminates on cycles', () => {
    const components = [comp('A', [['s', ['B']]]), comp('B', [['s', ['A']]])];
    const result = computeRejectCascade('A', components);
    expect(result.has('A')).toBe(true);
    expect(result.has('B')).toBe(true);
  });
});

describe('computeAcceptCascade', () => {
  it('cascades down the closure when accepting a root', () => {
    const components = [comp('Article', [['body', ['Card']]]), comp('Card', [['icon', ['Icon']]]), comp('Icon')];
    expect([...computeAcceptCascade('Article', components)].sort()).toEqual(['Article', 'Card', 'Icon']);
  });

  it('does NOT bubble up when accepting a leaf', () => {
    const components = [comp('Article', [['body', ['Card']]]), comp('Card')];
    expect([...computeAcceptCascade('Card', components)].sort()).toEqual(['Card']);
  });
});
