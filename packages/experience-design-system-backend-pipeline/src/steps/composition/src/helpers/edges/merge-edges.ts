import type { CompositionEdge } from './interchange-schema.js';

export type EdgeConflict = {
  parent: string;
  child: string;
  claims: CompositionEdge[];
};

export type MergeResult = {
  edges: CompositionEdge[];
  conflicts: EdgeConflict[];
};

export function mergeEdges(all: CompositionEdge[]): MergeResult {
  const edges: CompositionEdge[] = [];
  const seen = new Set<string>();
  const byPair = new Map<string, CompositionEdge[]>();
  for (const edge of all) {
    const identity = JSON.stringify([
      edge.parent,
      edge.child,
      edge.slot ?? null,
      edge.provenance,
      edge.confidence ?? null,
      edge.source ?? null,
    ]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    edges.push(edge);
    const pair = JSON.stringify([edge.parent, edge.child]);
    const claims = byPair.get(pair) ?? [];
    claims.push(edge);
    byPair.set(pair, claims);
  }
  const conflicts = [...byPair.values()]
    .filter((claims) => new Set(claims.map((edge) => edge.slot ?? null)).size > 1)
    .map((claims) => ({ parent: claims[0]!.parent, child: claims[0]!.child, claims }));
  return { edges, conflicts };
}
