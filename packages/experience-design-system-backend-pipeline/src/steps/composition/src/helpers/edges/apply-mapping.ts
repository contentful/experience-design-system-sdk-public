import type { RawComponentDefinition } from '../../../../extraction/src/types/component.js';
import type { CompositionClaim, CompositionEdge } from './interchange-schema.js';
import type { ApplyCompositionEdgesResult } from '../../types/contract.js';

export function applyCompositionEdges(
  components: RawComponentDefinition[],
  edges: CompositionEdge[],
): ApplyCompositionEdgesResult {
  const warnings: string[] = [];
  const cloned = cloneWithSharedStrings(components);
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

export function cloneWithSharedStrings<T>(value: T): T {
  const strings = new Map<string, string>();
  const copies = new Map<object, unknown>();
  const copy = (item: unknown): unknown => {
    if (typeof item === 'string') {
      let shared = strings.get(item);
      if (shared === undefined) {
        shared = structuredClone(item);
        strings.set(shared, shared);
      }
      return shared;
    }
    if (item === null || typeof item !== 'object') return item;
    const seen = copies.get(item);
    if (seen !== undefined) return seen;
    if (Array.isArray(item)) {
      const result: unknown[] = [];
      copies.set(item, result);
      for (const element of item) result.push(copy(element));
      return result;
    }
    if (Object.getPrototypeOf(item) !== Object.prototype) {
      const result = structuredClone(item);
      copies.set(item, result);
      return result;
    }
    const result = Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, copy(entry)]));
    copies.set(item, result);
    return result;
  };
  return copy(value) as T;
}
