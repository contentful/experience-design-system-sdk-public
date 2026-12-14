import { describe, expect, it } from 'vitest';
import type { CDFComponentEntry } from '@contentful/experience-design-system-types';
import { buildVisibleRows } from '../../../../src/tui/import/steps/07-scope-gate/sidebar/components/GroupedSidebar.js';
import { buildComponentGraph } from '../../../../src/tui/import/steps/07-scope-gate/graph/slot-graph.js';

function entry(allowed: string[]): CDFComponentEntry {
  return {
    $properties: { label: { $type: 'string' } },
    $slots: allowed.length > 0 ? { children: { $allowedComponents: allowed } } : {},
  } as unknown as CDFComponentEntry;
}

function rowsFor(edges: Record<string, string[]>, cycleParticipants = new Set<string>()) {
  const items = Object.entries(edges).map(([key, allowed]) => ({
    key,
    entry: entry(allowed),
    status: 'ok' as const,
  }));
  return buildVisibleRows({
    items,
    cycleParticipants,
    expandedGroups: new Set(),
    alwaysExpanded: true,
    graph: buildComponentGraph(items),
  });
}

describe('buildVisibleRows nesting', () => {
  it('lists direct children of a cycle member once and does not loop', () => {
    const rows = rowsFor({ A: ['B'], B: ['A', 'C'], C: [] }, new Set(['A', 'B']));
    const cycleChildren = rows.filter((r) => r.key.startsWith('cycle-child:A:'));
    expect(cycleChildren.map((r) => r.key)).toEqual(['cycle-child:A:B']);
  });
});
