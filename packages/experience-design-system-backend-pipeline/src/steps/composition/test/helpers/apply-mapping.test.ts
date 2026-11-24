import { describe, expect, it } from 'vitest';
import { applyCompositionEdges } from '../../src/helpers/edges/apply-mapping.js';
import type { CompositionEdge } from '../../src/helpers/edges/interchange-schema.js';
import type { RawComponentDefinition } from '../../../extraction/src/types/component.js';

function component(name: string, slots: RawComponentDefinition['slots'] = []): RawComponentDefinition {
  return { name, source: `${name}.tsx`, framework: 'react', props: [], slots };
}
const provenances = ['typed-slot', 'structural', 'manifest', 'doc', 'adapter:react', 'agent'] as const;

describe('applyCompositionEdges', () => {
  it.each(provenances)('preserves explicit restrictions without promoting a %s claim', (provenance) => {
    const components = [
      component('Layout', [{ name: 'content', isDefault: true, allowedComponents: ['Card'] }]),
      component('Button'),
      component('Card'),
    ];
    const edge: CompositionEdge = { parent: 'Layout', child: 'Button', slot: 'content', provenance };
    const result = applyCompositionEdges(components, [edge]);
    expect(result.components).toEqual(components);
    expect(result.components[0]).not.toBe(components[0]);
    expect(result.claims).toEqual([{ edge, target: { state: 'matched-slot', slot: 'content' } }]);
  });

  it.each(provenances)('does not manufacture a missing named or default slot from %s', (provenance) => {
    const components = [component('Layout'), component('Button')];
    const edges: CompositionEdge[] = [
      { parent: 'Layout', child: 'Button', slot: 'sidebar', provenance },
      { parent: 'Layout', child: 'Button', provenance },
    ];
    const result = applyCompositionEdges(components, edges);
    expect(result.components).toEqual(components);
    expect(result.claims).toEqual([
      { edge: edges[0], target: { state: 'missing-slot', slot: 'sidebar' } },
      { edge: edges[1], target: { state: 'unscoped' } },
    ]);
    expect(result.warnings.join(' ')).toContain('slot "sidebar" not found');
  });

  it('keeps unscoped observations separate even when an explicit default slot exists', () => {
    const components = [component('Layout', [{ name: 'main', isDefault: true }]), component('Button')];
    const edge: CompositionEdge = { parent: 'Layout', child: 'Button', provenance: 'structural' };
    const result = applyCompositionEdges(components, [edge]);
    expect(result.components).toEqual(components);
    expect(result.claims).toEqual([{ edge, target: { state: 'unscoped' } }]);
  });

  it('retains unresolved identities rather than silently dropping their source claims', () => {
    const edges: CompositionEdge[] = [
      { parent: 'Ghost', child: 'Button', provenance: 'doc' },
      { parent: 'Layout', child: 'Ghost', provenance: 'manifest' },
    ];
    const result = applyCompositionEdges([component('Layout'), component('Button')], edges);
    expect(result.claims).toEqual([
      { edge: edges[0], target: { state: 'unknown-parent' } },
      { edge: edges[1], target: { state: 'unknown-child' } },
    ]);
    expect(result.warnings).toHaveLength(2);
  });
});
