import { describe, it, expect } from 'vitest';
import type { CDFComponentEntry } from '@contentful/experience-design-system-types';
import { enumerateCycleBreaks } from '../../../src/tui/import/steps/09-review/helpers/enumerate-cycle-breaks.js';

const comp = (slots: Record<string, string[]>): CDFComponentEntry =>
  ({
    $type: 'component',
    $properties: {},
    $slots: Object.fromEntries(Object.entries(slots).map(([name, allowed]) => [name, { $allowedComponents: allowed }])),
  }) as unknown as CDFComponentEntry;

describe('enumerateCycleBreaks', () => {
  it('returns one break edge per cycle-path edge for a 2-node cycle', () => {
    const components = [
      { key: 'CycleA', entry: comp({ header: ['CycleB'] }) },
      { key: 'CycleB', entry: comp({ footer: ['CycleA'] }) },
    ];
    const cycle = {
      edges: [
        { fromComponent: 'CycleA', slotName: 'header', toComponent: 'CycleB' },
        { fromComponent: 'CycleB', slotName: 'footer', toComponent: 'CycleA' },
      ],
    };
    const breaks = enumerateCycleBreaks(cycle, components);
    expect(breaks).toEqual([
      { fromComponent: 'CycleA', slotName: 'header', toComponent: 'CycleB' },
      { fromComponent: 'CycleB', slotName: 'footer', toComponent: 'CycleA' },
    ]);
  });

  it('excludes an edge whose $allowedComponents no longer contains the target (stale cycle)', () => {
    const components = [
      { key: 'CycleA', entry: comp({ header: [] }) },
      { key: 'CycleB', entry: comp({ footer: ['CycleA'] }) },
    ];
    const cycle = {
      edges: [
        { fromComponent: 'CycleA', slotName: 'header', toComponent: 'CycleB' },
        { fromComponent: 'CycleB', slotName: 'footer', toComponent: 'CycleA' },
      ],
    };
    expect(enumerateCycleBreaks(cycle, components)).toEqual([
      { fromComponent: 'CycleB', slotName: 'footer', toComponent: 'CycleA' },
    ]);
  });
});
