import { countCharacterEdits } from '../../../steps/generation/src/helpers/existing-entities/count-character-edits.js';
import { MAX_CHARACTER_EDITS_FOR_LIKELY_MATCH } from '../../../steps/generation/src/helpers/existing-entities/find-nearly-matching-component.js';
import { simplifyNameForComparison } from '../../../steps/generation/src/helpers/existing-entities/simplify-name-for-comparison.js';
import type { ExistingContentfulEntities } from '../../../steps/generation/src/types/existing-entities.js';

const MAX_PER_PROP = 5;
const MAX_PROPS = 20;
const MAX_COMPONENTS = 5;
const MAX_REFERENCED = 20;
const MIN_REFERENCE_CHARS = 3;
const SOURCE_REFERENCE_BONUS = 10;

interface CandidateProp {
  name: string;
  type: string;
  category?: string;
}

interface TokenCandidate {
  name: string;
  type: string;
}

export interface SpaceCandidates {
  components: Array<{ id: string; name: string }>;
  tokens: Record<string, TokenCandidate[]>;
  referencedInSource: TokenCandidate[];
}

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

const mayBindToken = (prop: CandidateProp): boolean =>
  prop.category === 'design' || (!prop.category && !/=>|ReactNode|boolean/.test(prop.type));

export function recommendSpaceCandidates(input: {
  entities: ExistingContentfulEntities;
  componentName: string;
  props: readonly CandidateProp[];
  sources: readonly string[];
}): SpaceCandidates {
  const tokens = input.entities.tokens.map((token) => ({
    name: token.name,
    type: String(token.type ?? ''),
    words: words(token.name),
    referenced: token.name.length >= MIN_REFERENCE_CHARS && input.sources.some((source) => source.includes(token.name)),
  }));
  const pick = ({ name, type }: TokenCandidate): TokenCandidate => ({ name, type });

  const shortlist: Record<string, TokenCandidate[]> = {};
  for (const prop of input.props.filter(mayBindToken).slice(0, MAX_PROPS)) {
    const propWords = words(prop.name);
    const ranked = tokens
      .map((token) => ({
        token,
        score: overlap(propWords, token.words) + (token.referenced ? SOURCE_REFERENCE_BONUS : 0),
        shared: overlap(propWords, token.words),
      }))
      .filter((entry) => entry.shared > 0)
      .sort((a, b) => b.score - a.score || a.token.name.localeCompare(b.token.name))
      .slice(0, MAX_PER_PROP)
      .map((entry) => pick(entry.token));
    if (ranked.length) shortlist[prop.name] = ranked;
  }

  const components = rankComponentsByName(input.entities.components, input.componentName)
    .filter((match) => match.sharedWords > 0)
    .slice(0, MAX_COMPONENTS)
    .map(({ component }) => ({ id: component.sys.id, name: component.name }));

  const referencedInSource = tokens
    .filter((token) => token.referenced)
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_REFERENCED)
    .map(pick);

  return { components, tokens: shortlist, referencedInSource };
}
