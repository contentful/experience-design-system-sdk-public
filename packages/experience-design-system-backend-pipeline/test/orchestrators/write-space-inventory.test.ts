import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExistingContentfulEntities } from '../../src/steps/generation/src/types/existing-entities.js';
import { writeSpaceInventory } from '../../src/orchestrators/run-generate-components-session/helpers/write-space-inventory.js';

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

const tempDir = async () => {
  const directory = await mkdtemp(join(tmpdir(), 'space-inventory-test-'));
  directories.push(directory);
  return directory;
};

const entities = (tokens: Array<{ id: string; name: string; type: string }>, components: string[] = []) =>
  ({
    tokens: tokens.map(({ id, ...token }) => ({ sys: { id }, ...token })),
    components: components.map((name, i) => ({ sys: { id: `c-${i}` }, name })),
  }) as unknown as ExistingContentfulEntities;

async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
}

describe('writeSpaceInventory', () => {
  it('writes one sorted file per token type and group, a components file, and an index of every file', async () => {
    const base = await tempDir();
    const inventory = await writeSpaceInventory(
      base,
      entities(
        [
          { id: 't-2', name: 'spacing/md', type: 'dimension' },
          { id: 't-1', name: 'color.brand', type: 'color' },
          { id: 't-3', name: 'color.accent', type: 'color' },
          { id: 't-4', name: 'radius.sm', type: 'dimension' },
        ],
        ['Card', 'Button'],
      ),
    );
    const index = JSON.parse(inventory.indexInline);

    expect(inventory.directory).toBe(join(base, 'space-inventory'));
    expect(await listFiles(inventory.directory)).toEqual([
      'components.jsonl',
      'tokens/color/color.jsonl',
      'tokens/dimension/radius.jsonl',
      'tokens/dimension/spacing.jsonl',
    ]);
    expect(await readFile(join(inventory.directory, 'tokens/color/color.jsonl'), 'utf8')).toBe(
      '{"id":"t-3","name":"color.accent","type":"color"}\n{"id":"t-1","name":"color.brand","type":"color"}\n',
    );
    expect(index.components).toEqual({ file: join(inventory.directory, 'components.jsonl'), count: 2 });
    expect(index.tokens.count).toBe(4);
    expect(index.tokens.directory).toBe(join(inventory.directory, 'tokens'));
    expect(index.tokens.files[0]).toEqual({ file: 'color/color.jsonl', count: 2 });
    expect(index.tokensByType).toEqual({ color: 2, dimension: 2 });
  });

  it('keeps every file inside the inventory directory whatever the space names, and replaces an earlier inventory', async () => {
    const base = await tempDir();
    await mkdir(join(base, 'space-inventory', 'tokens', 'stale'), { recursive: true });
    await writeFile(join(base, 'space-inventory', 'tokens', 'stale', 'old.jsonl'), '{}\n');

    const inventory = await writeSpaceInventory(
      base,
      entities([
        { id: 'a', name: '../../escape/x', type: '../../etc' },
        { id: 'b', name: '/abs/y', type: 'C:\\Windows' },
        { id: 'c', name: '', type: '' },
      ]),
    );
    const files = await listFiles(inventory.directory);

    expect(files.every((file) => !file.startsWith('..') && !file.includes('stale'))).toBe(true);
    expect(await listFiles(base)).toEqual(files.map((file) => join('space-inventory', file)));
    expect(JSON.parse(inventory.indexInline).tokens.count).toBe(3);
  });
});
