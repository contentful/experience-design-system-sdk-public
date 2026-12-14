import { describe, it, expect } from 'vitest';

import {
  buildComponentGraph,
  type SlotGraphInput,
} from '../../../../src/tui/import/steps/07-scope-gate/graph/slot-graph.js';

type Entry = import('@contentful/experience-design-system-types').CDFComponentEntry;

function entryWithSlots(slots: Record<string, unknown[]>): Entry {
  return {
    $type: 'component',
    $properties: {},
    $slots: Object.fromEntries(
      Object.entries(slots).map(([slotName, allowed]) => [slotName, { $allowedComponents: allowed }]),
    ),
  } as Entry;
}

describe('buildComponentGraph — multi-row topology', () => {
  it('does not detect or reject cycles — A↔B just produces both edges', () => {
    const rows: SlotGraphInput[] = [
      { key: 'A', entry: entryWithSlots({ s: ['B'] }) },
      { key: 'B', entry: entryWithSlots({ s: ['A'] }) },
    ];
    expect(buildComponentGraph(rows)).toEqual([
      { name: 'A', slots: [{ name: 's', allowedComponents: ['B'] }] },
      { name: 'B', slots: [{ name: 's', allowedComponents: ['A'] }] },
    ]);
  });
});

describe('buildComponentGraph — $allowedComponents filtering', () => {
  it('filters out non-string members of $allowedComponents', () => {
    const rows: SlotGraphInput[] = [
      {
        key: 'A',
        entry: entryWithSlots({ s: ['B', 42, null, { name: 'nope' }, 'C'] }),
      },
    ];
    expect(buildComponentGraph(rows)).toEqual([{ name: 'A', slots: [{ name: 's', allowedComponents: ['B', 'C'] }] }]);
  });
});

describe('buildComponentGraph — stripRejectedEdges', () => {
  const rowWith = (status: string | undefined): SlotGraphInput => ({
    key: 'A',
    entry: entryWithSlots({ s: ['B'] }),
    status,
  });

  it("emits empty slots when stripRejectedEdges=true and status='error'", () => {
    expect(buildComponentGraph([rowWith('error')], { stripRejectedEdges: true })).toEqual([{ name: 'A', slots: [] }]);
  });

  it("emits empty slots when stripRejectedEdges=true and status='rejected'", () => {
    expect(buildComponentGraph([rowWith('rejected')], { stripRejectedEdges: true })).toEqual([
      { name: 'A', slots: [] },
    ]);
  });

  it("preserves edges when opts is omitted and status='error'", () => {
    expect(buildComponentGraph([rowWith('error')])).toEqual([
      { name: 'A', slots: [{ name: 's', allowedComponents: ['B'] }] },
    ]);
  });
});
