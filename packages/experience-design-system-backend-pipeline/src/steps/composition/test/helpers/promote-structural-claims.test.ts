import { describe, expect, it } from 'vitest';
import { resolveMapping } from '../../src/helpers/edges/resolve-mapping.js';
import type { CompositionEdge } from '../../src/helpers/edges/interchange-schema.js';
import type { RawComponentDefinition } from '../../../extraction/src/types/component.js';

function component(name: string, slots: RawComponentDefinition['slots'] = []): RawComponentDefinition {
  return { name, source: `${name}.tsx`, framework: 'react', props: [], slots };
}

function allowedEdges(components: RawComponentDefinition[]): string[] {
  return components.flatMap((parent) =>
    parent.slots.flatMap((slot) =>
      (slot.allowedComponents ?? []).map((child) => `${parent.name}.${slot.name}>${child}`),
    ),
  );
}

function hasCycle(components: RawComponentDefinition[]): boolean {
  const children = new Map(
    components.map((parent) => [parent.name, parent.slots.flatMap((slot) => slot.allowedComponents ?? [])]),
  );
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (name: string): boolean => {
    if (visiting.has(name)) return true;
    if (done.has(name)) return false;
    visiting.add(name);
    const cyclic = (children.get(name) ?? []).some(visit);
    visiting.delete(name);
    done.add(name);
    return cyclic;
  };
  return components.some((parent) => visit(parent.name));
}

describe('structural claim promotion', () => {
  it('promotes a structural claim on an existing slot to allowed components', async () => {
    const components = [
      component('Layout', [{ name: 'children', isDefault: true, structuralAllowedComponents: ['Card', 'Button'] }]),
      component('Card'),
      component('Button'),
    ];
    const result = await resolveMapping({ components });
    expect(allowedEdges(result.components)).toEqual(['Layout.children>Card', 'Layout.children>Button']);
    expect(components[0]!.slots[0]).not.toHaveProperty('allowedComponents');
  });

  it('adds structural children to a declared restriction without duplicates', async () => {
    const components = [
      component('Layout', [
        {
          name: 'content',
          isDefault: true,
          allowedComponents: ['Card'],
          structuralAllowedComponents: ['Card', 'Button'],
        },
      ]),
      component('Card'),
      component('Button'),
    ];
    const result = await resolveMapping({ components });
    expect(result.components[0]!.slots[0]!.allowedComponents).toEqual(['Card', 'Button']);
  });

  it.each(['manifest', 'doc'] as const)('keeps a %s claim as a claim only', async (provenance) => {
    const components = [component('Layout', [{ name: 'children', isDefault: true }]), component('Card')];
    const extraEdges: CompositionEdge[] = [
      { parent: 'Layout', child: 'Card', slot: 'children', provenance },
      { parent: 'Layout', child: 'Card', provenance },
    ];
    const result = await resolveMapping({ components, extraEdges });
    expect(result.components).toEqual(components);
    expect(result.sourceComposition.claims.map((claim) => claim.target.state)).toEqual(['matched-slot', 'unscoped']);
  });

  it('ignores a structural claim naming a slot the parent does not have', async () => {
    const components = [component('Layout'), component('Card')];
    const extraEdges: CompositionEdge[] = [
      { parent: 'Layout', child: 'Card', slot: 'sidebar', provenance: 'structural' },
    ];
    const result = await resolveMapping({ components, extraEdges });
    expect(result.components).toEqual(components);
    expect(result.sourceComposition.claims[0]!.target).toEqual({ state: 'missing-slot', slot: 'sidebar' });
  });

  it('introduces no cycle when a doc claim points back at a structural parent', async () => {
    const components = [
      component('Layout', [{ name: 'children', isDefault: true, structuralAllowedComponents: ['Card'] }]),
      component('Card', [{ name: 'children', isDefault: true }]),
    ];
    const extraEdges: CompositionEdge[] = [
      { parent: 'Card', child: 'Layout', slot: 'children', provenance: 'doc' },
      { parent: 'Card', child: 'Layout', provenance: 'manifest' },
    ];
    const result = await resolveMapping({ components, extraEdges });
    expect(allowedEdges(result.components)).toEqual(['Layout.children>Card']);
    expect(hasCycle(result.components)).toBe(false);
  });
});
