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
    label: key,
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

describe('buildVisibleRows labels', () => {
  it('shows each component by its label and orders the rows by label, not by key', () => {
    const items = [
      { key: 'id-2', label: 'Badge', entry: entry([]), status: 'ok' as const },
      { key: 'id-1', label: 'Card', entry: entry(['id-2']), status: 'ok' as const },
      { key: 'id-3', label: 'Avatar', entry: entry([]), status: 'ok' as const },
    ];
    const rows = buildVisibleRows({
      items,
      cycleParticipants: new Set(),
      expandedGroups: new Set(),
      alwaysExpanded: true,
      graph: buildComponentGraph(items),
    });
    expect(rows.map((r) => r.label)).toEqual(['▾ Card (1 dep)', '└─ Badge', 'Avatar']);
    const flat = buildVisibleRows({
      items,
      cycleParticipants: new Set(),
      expandedGroups: new Set(),
      viewMode: 'flat',
      graph: buildComponentGraph(items),
    });
    expect(flat.map((r) => r.label)).toEqual(['Avatar', 'Badge', 'Card (1 dep)']);
  });
});
