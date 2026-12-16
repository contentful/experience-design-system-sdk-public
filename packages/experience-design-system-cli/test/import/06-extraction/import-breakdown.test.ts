import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readImportBreakdown } from '../../../src/tui/import/steps/06-extraction/import-breakdown.js';

let dir = '';
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('the import breakdown', () => {
  it('counts and sizes the source files, the extracted components and the target space by bucket', async () => {
    dir = await mkdtemp(join(tmpdir(), 'import-breakdown-'));
    const tsx = join(dir, 'Card.tsx');
    const css = join(dir, 'card.css');
    await writeFile(tsx, 'x'.repeat(100));
    await writeFile(css, 'y'.repeat(40));
    const entitiesPath = join(dir, 'entities.json');
    const entities = JSON.stringify({
      components: [{ sys: { id: 'c1' } }],
      tokens: [{ type: 'color' }, { type: 'color' }, { type: 'dimension' }],
    });
    await writeFile(entitiesPath, entities);

    const breakdown = await readImportBreakdown({
      filePaths: [tsx, css, join(dir, 'missing.tsx')],
      components: [
        {
          name: 'Card',
          framework: 'react',
          source: 'z'.repeat(80),
          props: [
            { name: 'title', type: 'string', required: true, category: 'content' },
            { name: 'size', type: "'sm' | 'lg'", required: false, category: 'design' },
            { name: 'onClick', type: '() => void', required: false },
            { name: 'icon', type: 'React.ReactNode', required: false },
          ],
          slots: [{ name: 'children', isDefault: true }],
        },
        { name: 'Bare' } as never,
      ],
      existingEntitiesPath: entitiesPath,
    });

    expect(breakdown).toEqual({
      files: {
        count: 3,
        bytes: 140,
        unreadable: 1,
        by_extension: { '.tsx': { files: 2, bytes: 100 }, '.css': { files: 1, bytes: 40 } },
      },
      components: {
        count: 2,
        source_chars: 80,
        props: 4,
        slots: 1,
        max_props: 4,
        by_framework: { react: 1, unknown: 1 },
        props_by_category: { content: 1, design: 1, none: 2 },
        props_by_type: { string: 1, 'literal union': 1, function: 1, node: 1 },
      },
      space: { file_bytes: entities.length, components: 1, tokens: 3, tokens_by_type: { color: 2, dimension: 1 } },
    });
  });

  it('classifies a prop type that is a very long string union, with or without undefined, without hanging', async () => {
    const literals = Array.from({ length: 60 }, (_, i) => `"variant-${i}"`).join(' | ');
    const breakdown = await readImportBreakdown({
      filePaths: [],
      components: [
        {
          name: 'Button',
          props: [
            { name: 'variant', type: literals, required: true },
            { name: 'tone', type: `${literals} | undefined`, required: false },
            { name: 'label', type: '"a|b" | "c"', required: false },
          ],
          slots: [],
        } as never,
      ],
      existingEntitiesPath: null,
    });

    expect(breakdown.components.props_by_type).toEqual({ 'literal union': 2, other: 1 });
  });
});
