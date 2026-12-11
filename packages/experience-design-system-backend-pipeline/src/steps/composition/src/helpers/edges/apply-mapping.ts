import type { RawComponentDefinition } from '../../../../extraction/src/types/component.js';
import type { CompositionClaim, CompositionEdge } from './interchange-schema.js';
import type { ApplyCompositionEdgesResult } from '../../types/contract.js';

export function applyCompositionEdges(
  components: RawComponentDefinition[],
  edges: CompositionEdge[],
): ApplyCompositionEdgesResult {
  const warnings: string[] = [];
  const cloned = structuredClone(components);
  const byName = new Map(cloned.map((component) => [component.name, component]));
  const claims: CompositionClaim[] = edges.map((edge) => {
    const parent = byName.get(edge.parent);
    if (!parent) {
      warnings.push(`unresolved claim: unknown parent "${edge.parent}" (${edge.parent}→${edge.child})`);
      return { edge, target: { state: 'unknown-parent' } };
    }
    if (!byName.has(edge.child)) {
      warnings.push(`unresolved claim: unknown child "${edge.child}" (${edge.parent}→${edge.child})`);
      return { edge, target: { state: 'unknown-child' } };
    }
    if (edge.slot === undefined) return { edge, target: { state: 'unscoped' } };
    if (parent.slots.some((slot) => slot.name === edge.slot))
      return { edge, target: { state: 'matched-slot', slot: edge.slot } };
    warnings.push(`unresolved claim: slot "${edge.slot}" not found on "${edge.parent}" (${edge.parent}→${edge.child})`);
    return { edge, target: { state: 'missing-slot', slot: edge.slot } };
  });
  return { components: cloned, warnings, claims };
}

export { applyCompositionEdges as applyMapping };
