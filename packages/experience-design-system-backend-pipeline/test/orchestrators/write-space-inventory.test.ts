import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExistingContentfulEntities } from '../../src/steps/generation/src/types/existing-entities.js';
import { writeSpaceInventory } from '../../src/orchestrators/run-generate-components-session/helpers/write-space-inventory.js';

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe('writeSpaceInventory', () => {
  it('writes sorted JSON Lines and a bounded index', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'space-inventory-test-'));
    directories.push(directory);
    const tokens = [
      { sys: { id: 't-2' }, name: 'spacing/md', type: 'dimension' },
      { sys: { id: 't-1' }, name: 'color.brand', type: 'color' },
      { sys: { id: 't-3' }, name: 'color.accent', type: 'color' },
      ...Array.from({ length: 41 }, (_, i) => ({ sys: { id: `g-${i}` }, name: `group${i}/a`, type: 'color' })),
    ];
    const entities = {
      tokens,
      components: [
        { sys: { id: 'c-2' }, name: 'Card' },
        { sys: { id: 'c-1' }, name: 'Button' },
      ],
    } as unknown as ExistingContentfulEntities;

    const inventory = await writeSpaceInventory(directory, entities);
    const index = JSON.parse(inventory.indexInline);

    expect(await readFile(join(directory, 'space-components.jsonl'), 'utf8')).toBe(
      '{"id":"c-1","name":"Button"}\n{"id":"c-2","name":"Card"}\n',
    );
    expect((await readFile(index.tokens.file, 'utf8')).split('\n').slice(0, 2)).toEqual([
      '{"id":"t-3","name":"color.accent","type":"color"}',
      '{"id":"t-1","name":"color.brand","type":"color"}',
    ]);
    expect(index.tokens.count).toBe(44);
    expect(index.components).toEqual({ file: join(directory, 'space-components.jsonl'), count: 2 });
    expect(index.tokensByType).toEqual({ color: 43, dimension: 1 });
    expect(Object.keys(index.tokenGroups)).toHaveLength(40);
    expect(index.tokenGroups.color).toBe(2);
    expect(index.tokenGroupsNotShown).toBe(3);
  });
});
