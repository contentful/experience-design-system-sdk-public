import { describe, expect, it } from 'vitest';
import { mergeEdges } from '../../src/helpers/edges/merge-edges.js';
import type { CompositionEdge } from '../../src/helpers/edges/interchange-schema.js';

describe('mergeEdges', () => {
  it('returns empty result for no claims', () => {
    expect(mergeEdges([])).toEqual({ edges: [], conflicts: [] });
  });

  it('retains all provenance equivalents without assigning authority', () => {
    const provenances = ['agent', 'adapter:react', 'doc', 'manifest', 'structural', 'typed-slot'] as const;
    const claims = provenances.map((provenance) => ({ parent: 'A', child: 'B', slot: 'content', provenance }));
    expect(mergeEdges(claims)).toEqual({ edges: claims, conflicts: [] });
    expect(mergeEdges([...claims].reverse()).edges).toEqual([...claims].reverse());
  });

  it('retains the same child in multiple slots and exposes competing target claims', () => {
    const claims: CompositionEdge[] = [
      { parent: 'A', child: 'B', slot: 'header', provenance: 'agent' },
      { parent: 'A', child: 'B', slot: 'footer', provenance: 'structural' },
      { parent: 'A', child: 'C', provenance: 'manifest' },
    ];
    const result = mergeEdges(claims);
    expect(result.edges).toEqual(claims);
    expect(result.conflicts).toEqual([{ parent: 'A', child: 'B', claims: claims.slice(0, 2) }]);
    expect(result.conflicts[0]).not.toHaveProperty('winner');
    expect(result.conflicts[0]).not.toHaveProperty('loser');
  });

  it('deduplicates only identical complete claims and retains differing confidence', () => {
    const first: CompositionEdge = { parent: 'A', child: 'B', provenance: 'agent', confidence: 0.2 };
    const second = { ...first, confidence: 0.8 };
    expect(mergeEdges([first, { ...first }, second])).toEqual({ edges: [first, second], conflicts: [] });
  });
});
