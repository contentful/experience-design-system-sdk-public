import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { openPipelineDb, getOrCreateSession } from '../../src/persistence/src/session/repositories/db.js';
import {
  loadRemoteEntities,
  replaceRemoteEntities,
} from '../../src/persistence/src/session/repositories/remote-entities.js';
import type {
  ExistingContentfulEntities,
  FetchedContentfulEntities,
} from '../../src/steps/generation/src/types/existing-entities.js';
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
    const pointer = JSON.parse(inventory.indexInline);
    const indexText = await readFile(pointer.index, 'utf8');
    const index = JSON.parse(indexText);

    expect(inventory.indexInline).toBe(JSON.stringify(pointer));
    expect(indexText).toBe(`${JSON.stringify(index)}\n`);

    expect(inventory.directory).toBe(join(base, 'space-inventory'));
    expect(await listFiles(inventory.directory)).toEqual([
      'components.jsonl',
      'index.json',
      'tokens/color/color.jsonl',
      'tokens/dimension/radius.jsonl',
      'tokens/dimension/spacing.jsonl',
    ]);
    expect(await readFile(join(inventory.directory, 'tokens/color/color.jsonl'), 'utf8')).toBe(
      '{"id":"t-3","name":"color.accent","type":"color"}\n{"id":"t-1","name":"color.brand","type":"color"}\n',
    );
    expect(pointer).toEqual({
      index: join(inventory.directory, 'index.json'),
      components: { file: join(inventory.directory, 'components.jsonl'), count: 2 },
      tokens: { directory: join(inventory.directory, 'tokens'), count: 4 },
    });
    expect(index.components).toEqual(pointer.components);
    expect(index.tokens.files).toEqual([
      { file: 'color/color.jsonl', type: 'color', group: 'color', count: 2 },
      { file: 'dimension/radius.jsonl', type: 'dimension', group: 'radius', count: 1 },
      { file: 'dimension/spacing.jsonl', type: 'dimension', group: 'spacing', count: 1 },
    ]);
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
    const index = JSON.parse(await readFile(join(inventory.directory, 'index.json'), 'utf8'));
    expect(index.tokens.files.reduce((sum: number, file: { count: number }) => sum + file.count, 0)).toBe(3);
  });

  it('writes the same files from the stored space rows as from the fetched response', async () => {
    const fetched = JSON.parse(
      readFileSync(new URL('../persistence/fixtures/space-response.json', import.meta.url), 'utf8'),
    ) as FetchedContentfulEntities;
    const db = openPipelineDb(':memory:');
    const { sessionId } = getOrCreateSession(db, undefined, undefined, { command: 'analyze extract' });
    replaceRemoteEntities(db, sessionId, fetched);
    const read = async (entities: ExistingContentfulEntities) => {
      const base = await tempDir();
      const inventory = await writeSpaceInventory(base, entities);
      const files = await listFiles(inventory.directory);
      const contents = await Promise.all(files.map((file) => readFile(join(inventory.directory, file), 'utf8')));
      return {
        indexInline: inventory.indexInline.replaceAll(base, '<base>'),
        files: Object.fromEntries(files.map((file, i) => [file, contents[i]!.replaceAll(base, '<base>')])),
      };
    };

    const fromResponse = await read(fetched as unknown as ExistingContentfulEntities);
    expect(Object.keys(fromResponse.files)).toHaveLength(4);
    expect(await read(loadRemoteEntities(db, sessionId)!)).toEqual(fromResponse);
  });
});
