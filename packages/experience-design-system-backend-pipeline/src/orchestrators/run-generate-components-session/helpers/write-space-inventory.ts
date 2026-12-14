import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { summarizeForMapTokens } from '../../../steps/generation/src/controller/existing-entities/summarize-for-map-tokens.js';
import type { ExistingContentfulEntities } from '../../../steps/generation/src/types/existing-entities.js';

const INVENTORY_DIRECTORY = 'space-inventory';
const MAX_SLUG_CHARS = 60;

export interface SpaceInventory {
  directory: string;
  indexInline: string;
}

interface InventoryToken {
  id: string;
  name: string;
  type: string;
}

function slug(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_CHARS);
  return cleaned || 'other';
}

function toJsonLines(entries: Array<{ name: string }>): string {
  return [...entries]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => `${JSON.stringify(entry)}\n`)
    .join('');
}

function countBy<T>(items: readonly T[], key: (item: T) => string): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
}

export async function writeSpaceInventory(
  baseDirectory: string,
  entities: ExistingContentfulEntities,
): Promise<SpaceInventory> {
  const directory = join(baseDirectory, INVENTORY_DIRECTORY);
  await rm(directory, { recursive: true, force: true });
  await mkdir(join(directory, 'tokens'), { recursive: true });

  const componentsPath = join(directory, 'components.jsonl');
  await writeFile(componentsPath, toJsonLines(entities.components.map((c) => ({ id: c.sys.id, name: c.name }))));

  const tokens: InventoryToken[] = summarizeForMapTokens({ entities }).tokens;
  const files = new Map<string, { type: string; group: string; tokens: InventoryToken[] }>();
  for (const token of tokens) {
    const type = slug(token.type ?? '');
    const group = slug(token.name.split(/[./]/)[0] ?? '');
    const path = join(directory, 'tokens', type, `${group}.jsonl`);
    const file = files.get(path) ?? { type, group, tokens: [] };
    file.tokens.push(token);
    files.set(path, file);
  }
  for (const [path, file] of files) {
    await mkdir(join(directory, 'tokens', file.type), { recursive: true });
    await writeFile(path, toJsonLines(file.tokens));
  }

  const listed = [...files]
    .map(([path, entry]) => ({
      file: `${entry.type}/${entry.group}.jsonl`,
      type: entry.type,
      group: entry.group,
      count: entry.tokens.length,
      path,
    }))
    .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))
    .map(({ path: _path, ...file }) => file);
  const indexPath = join(directory, 'index.json');
  const components = { file: componentsPath, count: entities.components.length };
  const tokensDirectory = join(directory, 'tokens');
  await writeFile(
    indexPath,
    `${JSON.stringify(
      {
        components,
        tokens: { directory: tokensDirectory, count: tokens.length, files: listed },
        tokensByType: Object.fromEntries(countBy(tokens, (token) => token.type)),
      },
      null,
      2,
    )}\n`,
  );
  const pointer = { index: indexPath, components, tokens: { directory: tokensDirectory, count: tokens.length } };
  return { directory, indexInline: JSON.stringify(pointer, null, 2) };
}
