import { expect, it } from 'vitest';
import { collectManifestDocEdges } from '../../src/helpers/edges/manifest-doc-evidence.js';

it('retains each metadata property target and exact source statement independently', () => {
  const values = { type: 'SLOT', preferredValues: [{ name: 'button' }] };
  const content = JSON.stringify({
    component: { name: 'layout' },
    variantsMeta: { componentPropertyDefinitions: { header: values, footer: values } },
  });
  const claims = collectManifestDocEdges(
    [{ path: '/example/manifest.json', content }],
    [{ name: 'Layout' }, { name: 'Button' }],
    new Set(['Layout', 'Button']),
  );
  expect(claims).toEqual(
    ['header', 'footer'].map((slot) => ({
      parent: 'Layout',
      child: 'Button',
      slot,
      provenance: 'manifest',
      source: {
        path: '/example/manifest.json',
        reference: `variantsMeta.componentPropertyDefinitions.${slot}`,
        text: JSON.stringify(values),
      },
    })),
  );
});

it('retains separately located documentation statements without treating prose as a restriction', () => {
  const lines = ['children include **`Button`**', 'a slot sometimes contains **`Button`**'];
  const claims = collectManifestDocEdges(
    [{ path: '/example/AGENTS.md', content: lines.join('\n') }],
    [
      { name: 'Layout', sourcePath: '/example/Layout.tsx' },
      { name: 'Button', sourcePath: '/other/Button.tsx' },
    ],
    new Set(['Layout', 'Button']),
  );
  expect(claims).toEqual(
    lines.map((text, index) => ({
      parent: 'Layout',
      child: 'Button',
      provenance: 'doc',
      source: { path: '/example/AGENTS.md', startLine: index + 1, endLine: index + 1, text },
    })),
  );
});
