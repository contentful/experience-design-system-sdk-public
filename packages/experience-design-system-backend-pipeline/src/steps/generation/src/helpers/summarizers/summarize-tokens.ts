import type { ExistingToken } from '../../types/existing-entities.js';

/** Collapse a token list into `{ count, kinds }`. */
export function summarizeTokens(tokens: readonly ExistingToken[]): { count: number; kinds: string[] } {
  const kinds = new Set<string>();
  for (const t of tokens) kinds.add(t.type);
  return { count: tokens.length, kinds: [...kinds].sort() };
}
