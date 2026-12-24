import { describe, it, expect } from 'vitest';
import {
  acceptFrom,
  computeRejectCascade,
  computeAcceptCascade,
  rejectFrom,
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

describe('accepting and rejecting one of two same-name components', () => {
  const graph = [comp('Card', [['actions', ['Button']]]), comp('Button'), comp('Icon')];
  const row = (componentId: string, key: string) => ({ componentId, key, status: 'needs-review' as const });
  const rows = [row('card', 'Card'), row('primary', 'Button'), row('legacy', 'Button'), row('icon', 'Icon')];
  const statuses = (next: ReadonlyArray<{ componentId: string; status: string }>) =>
    Object.fromEntries(next.map((r) => [r.componentId, r.status]));

  it('rejects only the chosen row and its parents', () => {
    expect(statuses(rejectFrom(rows, rows[2]!, graph))).toEqual({
      card: 'rejected',
      primary: 'needs-review',
      legacy: 'rejected',
      icon: 'needs-review',
    });
  });

  it('accepts only the chosen row and its children', () => {
    expect(statuses(acceptFrom(rows, rows[0]!, graph))).toEqual({
      card: 'accepted',
      primary: 'accepted',
      legacy: 'accepted',
      icon: 'needs-review',
    });
    expect(statuses(acceptFrom(rows, rows[1]!, graph))).toEqual({
      card: 'needs-review',
      primary: 'accepted',
      legacy: 'needs-review',
      icon: 'needs-review',
    });
  });

  it('sends the children of a rejected row back to review, but not its same-name twin', () => {
    const accepted = rows.map((r) => ({ ...r, status: 'accepted' as const }));
    expect(statuses(rejectFrom(accepted, accepted[0]!, graph))).toEqual({
      card: 'rejected',
      primary: 'needs-review',
      legacy: 'needs-review',
      icon: 'accepted',
    });
    expect(statuses(rejectFrom(accepted, accepted[1]!, graph))).toEqual({
      card: 'rejected',
      primary: 'rejected',
      legacy: 'accepted',
      icon: 'accepted',
    });
  });
});

describe('model rows', () => {
  const binding = (prop: string) => ({ componentId: 'hero', propertyId: JSON.stringify(['hero', prop]) });
  const graph = [
    comp('Page', [['hero', ['Hero']]]),
    comp('Hero', [
      ['cta', ['HeroCta']],
      ['badge', ['HeroBadge']],
    ]),
    comp('HeroCta', [['link', ['HeroCtaLink']]]),
    comp('HeroCtaLink'),
    comp('HeroBadge'),
  ];
  const rows = [
    { componentId: 'page', key: 'Page', status: 'accepted' as const },
    { componentId: 'hero', key: 'Hero', status: 'accepted' as const },
    { componentId: 'm1', key: 'HeroCta', status: 'accepted' as const, entry: { $model: binding('cta') } },
    { componentId: 'm2', key: 'HeroCtaLink', status: 'accepted' as const, entry: { $model: binding('cta') } },
    { componentId: 'm3', key: 'HeroBadge', status: 'accepted' as const, entry: { $model: binding('badge') } },
  ];

  it('rejects only the models of the same prop and leaves the owner and its ancestors alone', () => {
    const next = rejectFrom(rows, rows[3]!, graph);
    expect(next.map((row) => [row.key, row.status])).toEqual([
      ['Page', 'accepted'],
      ['Hero', 'accepted'],
      ['HeroCta', 'rejected'],
      ['HeroCtaLink', 'rejected'],
      ['HeroBadge', 'accepted'],
    ]);
  });

  it('accepts the models again when the owner is accepted', () => {
    const rejected = rejectFrom(rows, rows[2]!, graph);
    expect(acceptFrom(rejected, rows[1]!, graph).every((row) => row.status === 'accepted')).toBe(true);
  });

  it('accepts every model of the prop when one of them is accepted again', () => {
    const rejected = rejectFrom(rows, rows[3]!, graph);
    const next = acceptFrom(rejected, rows[3]!, graph);
    expect(next.map((row) => [row.key, row.status])).toEqual(rows.map((row) => [row.key, 'accepted']));
  });
});
