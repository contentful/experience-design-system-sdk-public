import { countCharacterEdits } from '../../steps/generation/src/helpers/existing-entities/count-character-edits.js';
import { MAX_CHARACTER_EDITS_FOR_LIKELY_MATCH } from '../../steps/generation/src/helpers/existing-entities/find-nearly-matching-component.js';
import { simplifyNameForComparison } from '../../steps/generation/src/helpers/existing-entities/simplify-name-for-comparison.js';

function words(value: string): Set<string> {
  return new Set(
    value
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 2),
  );
}

const overlap = (a: Set<string>, b: Set<string>): number => [...a].filter((word) => b.has(word)).length;

export interface NameMatch<T> {
  component: T;
  edits: number;
  sharedWords: number;
}

export function rankComponentsByName<T extends { name: string; nameKey: string }>(
  components: readonly T[],
  name: string,
): Array<NameMatch<T>> {
  const target = simplifyNameForComparison(name);
  const targetWords = words(name);
  const likely = (match: NameMatch<T>) => (match.edits <= MAX_CHARACTER_EDITS_FOR_LIKELY_MATCH ? 0 : 1);
  return components
    .map((component) => ({
      component,
      edits: countCharacterEdits(target, component.nameKey),
      sharedWords: overlap(targetWords, words(component.name)),
    }))
    .sort(
      (a, b) =>
        likely(a) - likely(b) ||
        b.sharedWords - a.sharedWords ||
        a.edits - b.edits ||
        a.component.name.length - b.component.name.length ||
        a.component.name.localeCompare(b.component.name),
    );
}
