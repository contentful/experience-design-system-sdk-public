import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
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
  const files = new Map<string, string>();
  files.set('components.jsonl', toJsonLines(entities.components.map((c) => ({ id: c.sys.id, name: c.name }))));

  const tokens: InventoryToken[] = summarizeForMapTokens({ entities }).tokens;
  const groups = new Map<string, { type: string; group: string; tokens: InventoryToken[] }>();
  for (const token of tokens) {
    const type = slug(token.type ?? '');
    const group = slug(token.name.split(/[./]/)[0] ?? '');
    const file = `${type}/${group}.jsonl`;
    const entry = groups.get(file) ?? { type, group, tokens: [] };
    entry.tokens.push(token);
    groups.set(file, entry);
  }
  for (const [file, entry] of groups) files.set(join('tokens', file), toJsonLines(entry.tokens));

  const tokensByType = Object.fromEntries(countBy(tokens, (token) => token.type));
  const digest = createHash('sha256').update(`${JSON.stringify(tokensByType)}\0`);
  for (const [path, content] of [...files].sort(([a], [b]) => a.localeCompare(b)))
    digest.update(`${path}\0${content}\0`);
  const root = join(baseDirectory, INVENTORY_DIRECTORY);
  const directory = join(root, digest.digest('hex'));

  const listed = [...groups]
    .map(([file, entry]) => ({ file, type: entry.type, group: entry.group, count: entry.tokens.length }))
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));
  const components = { file: join(directory, 'components.jsonl'), count: entities.components.length };
  const tokensDirectory = join(directory, 'tokens');
  const indexPath = join(directory, 'index.json');
  files.set(
    'index.json',
    `${JSON.stringify({
      components,
      tokens: { directory: tokensDirectory, count: tokens.length, files: listed },
      tokensByType,
    })}\n`,
  );

  if (!existsSync(directory)) await publishInventory(root, directory, files);
  const pointer = { index: indexPath, components, tokens: { directory: tokensDirectory, count: tokens.length } };
  return { directory, indexInline: JSON.stringify(pointer) };
}

async function publishInventory(root: string, directory: string, files: Map<string, string>): Promise<void> {
  await mkdir(root, { recursive: true });
  const staging = await mkdtemp(join(root, '.staging-'));
  try {
    for (const [path, content] of files) {
      await mkdir(dirname(join(staging, path)), { recursive: true });
      await writeFile(join(staging, path), content);
    }
    await rename(staging, directory);
  } catch (error) {
    if (!existsSync(directory)) throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
