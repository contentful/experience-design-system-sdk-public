import type { RawComponentDefinition } from '../../../../extraction/src/types/component.js';
import type { CompositionClaim } from './interchange-schema.js';

function structuralChildrenBySlot(claims: CompositionClaim[]): Map<string, Map<string, string[]>> {
  const byParent = new Map<string, Map<string, string[]>>();
  for (const { edge, target } of claims) {
    if (edge.provenance !== 'structural' || target.state !== 'matched-slot') continue;
    const bySlot = byParent.get(edge.parent) ?? new Map<string, string[]>();
    bySlot.set(target.slot, [...(bySlot.get(target.slot) ?? []), edge.child]);
    byParent.set(edge.parent, bySlot);
  }
  return byParent;
}

export function promoteStructuralClaims(
  components: RawComponentDefinition[],
  claims: CompositionClaim[],
): RawComponentDefinition[] {
  const promoted = structuralChildrenBySlot(claims);
  return components.map((component) => {
    const bySlot = promoted.get(component.name);
    if (!bySlot) return component;
    return {
      ...component,
      slots: component.slots.map((slot) => {
        const children = bySlot.get(slot.name);
        if (!children) return slot;
        return { ...slot, allowedComponents: [...new Set([...(slot.allowedComponents ?? []), ...children])] };
      }),
    };
  });
}
