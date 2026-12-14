import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { summarizeForMapTokens } from '../../../steps/generation/src/controller/existing-entities/summarize-for-map-tokens.js';
import type { ExistingContentfulEntities } from '../../../steps/generation/src/types/existing-entities.js';

const MAX_TOKEN_GROUPS = 40;

export interface SpaceInventory {
  directory: string;
  indexInline: string;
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
  directory: string,
  entities: ExistingContentfulEntities,
): Promise<SpaceInventory> {
  const tokensPath = join(directory, 'space-tokens.jsonl');
  const componentsPath = join(directory, 'space-components.jsonl');
  await writeFile(tokensPath, toJsonLines(summarizeForMapTokens({ entities }).tokens));
  await writeFile(componentsPath, toJsonLines(entities.components.map((c) => ({ id: c.sys.id, name: c.name }))));
  const groups = countBy(entities.tokens, (token) => token.name.split(/[./]/)[0]!);
  const index = {
    tokens: { file: tokensPath, count: entities.tokens.length },
    components: { file: componentsPath, count: entities.components.length },
    tokensByType: Object.fromEntries(countBy(entities.tokens, (token) => token.type)),
    tokenGroups: Object.fromEntries(groups.slice(0, MAX_TOKEN_GROUPS)),
    ...(groups.length > MAX_TOKEN_GROUPS ? { tokenGroupsNotShown: groups.length - MAX_TOKEN_GROUPS } : {}),
  };
  return { directory, indexInline: JSON.stringify(index, null, 2) };
}
