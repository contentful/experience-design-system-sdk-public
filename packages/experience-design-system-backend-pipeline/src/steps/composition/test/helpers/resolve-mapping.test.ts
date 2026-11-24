import { expect, it } from 'vitest';
import { resolveMapping } from '../../src/helpers/edges/resolve-mapping.js';
import type { RawComponentDefinition } from '../../../extraction/src/types/component.js';

it('retains declarations in both slots and structural contradictions, promoting only the structural claim', async () => {
  const components: RawComponentDefinition[] = [
    {
      name: 'Layout',
      source: 'Layout.tsx',
      framework: 'react',
      props: [{ name: 'input', type: 'string', required: true }],
      slots: [
        { name: 'header', isDefault: false, allowedComponents: ['Button'] },
        { name: 'footer', isDefault: false, allowedComponents: ['Button'] },
        { name: 'main', isDefault: true, structuralAllowedComponents: ['Card'] },
      ],
    },
    { name: 'Button', source: 'Button.tsx', framework: 'react', props: [], slots: [] },
    { name: 'Card', source: 'Card.tsx', framework: 'react', props: [], slots: [] },
  ];
  const extraEdges = [{ parent: 'Layout', child: 'Card', slot: 'header', provenance: 'manifest' as const }];
  const result = await resolveMapping({ components, extraEdges });
  expect(result.components[0]!.slots).toEqual([
    components[0]!.slots[0],
    components[0]!.slots[1],
    { ...components[0]!.slots[2], allowedComponents: ['Card'] },
  ]);
  expect(result.components.slice(1)).toEqual(components.slice(1));
  expect(result.sourceComposition.claims).toHaveLength(4);
  expect(result.sourceComposition.claims.filter((claim) => claim.edge.child === 'Button')).toHaveLength(2);
  expect(result.sourceComposition.conflicts).toHaveLength(2);
  expect(components[0]!.slots[2]).not.toHaveProperty('allowedComponents');
});
