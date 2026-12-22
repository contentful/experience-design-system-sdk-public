import { describe, expect, it } from 'vitest';
import type { ExistingContentfulEntities } from '../../src/steps/generation/src/types/existing-entities.js';
import {
  rankComponentsByName,
  recommendSpaceCandidates,
} from '../../src/orchestrators/run-generate-components-session/helpers/recommend-space-candidates.js';
import { simplifyNameForComparison } from '../../src/steps/generation/src/helpers/existing-entities/simplify-name-for-comparison.js';

const entities = (tokens: Array<[string, string]>, components: string[] = []) =>
  ({
    tokens: tokens.map(([name, type], i) => ({ sys: { id: `t-${i}` }, name, type })),
    components: components.map((name, i) => ({
      sys: { id: `c-${i}` },
      name,
      nameKey: simplifyNameForComparison(name),
    })),
  }) as unknown as ExistingContentfulEntities;

describe('recommendSpaceCandidates', () => {
  it('shortlists tokens per design prop by shared name words, ranking tokens named in the source first', () => {
    const result = recommendSpaceCandidates({
      entities: entities([
        ['color.primary', 'color'],
        ['color.background', 'color'],
        ['spacing.md', 'dimension'],
        ['spacing.lg', 'dimension'],
        ['radius.sm', 'dimension'],
        ['font.weight.bold', 'fontWeight'],
      ]),
      componentName: 'Card',
      props: [
        { name: 'backgroundColor', type: 'string', category: 'design' },
        { name: 'spacing', type: 'string', category: 'design' },
        { name: 'onClick', type: '() => void', category: 'state' },
        { name: 'label', type: 'string', category: 'content' },
      ],
      sources: ['const Card = ({ spacing = designTokens["spacing.lg"] }) => null'],
    });

    expect(result.tokens).toEqual({
      backgroundColor: [
        { name: 'color.background', type: 'color' },
        { name: 'color.primary', type: 'color' },
      ],
      spacing: [
        { name: 'spacing.lg', type: 'dimension' },
        { name: 'spacing.md', type: 'dimension' },
      ],
    });
    expect(result.referencedInSource).toEqual([{ name: 'spacing.lg', type: 'dimension' }]);
  });

  it('caps each shortlist and recommends space components that share words with the component name', () => {
    const result = recommendSpaceCandidates({
      entities: entities(
        Array.from({ length: 30 }, (_, i): [string, string] => [`color.shade${String(i).padStart(2, '0')}`, 'color']),
        ['PrimaryButton', 'Button', 'IconButton', 'Card', 'Hero'],
      ),
      componentName: 'Button',
      props: [{ name: 'color', type: 'string', category: 'design' }],
      sources: [],
    });

    expect(result.tokens.color).toHaveLength(5);
    expect(result.components.map((component) => component.name)).toEqual(['Button', 'IconButton', 'PrimaryButton']);
  });

  it('recommends a name within two edits ahead of one sharing more words', () => {
    const result = recommendSpaceCandidates({
      entities: entities([], ['Primary Button Group', 'PrimaryButtons']),
      componentName: 'PrimaryButton',
      props: [],
      sources: [],
    });

    expect(result.components.map((component) => component.name)).toEqual(['PrimaryButtons', 'Primary Button Group']);
  });

  it('recommends nothing when no space entity shares a word with the component or its design props', () => {
    const result = recommendSpaceCandidates({
      entities: entities([['elevation.high', 'shadow']], ['Hero']),
      componentName: 'Badge',
      props: [{ name: 'tone', type: "'info' | 'warn'", category: 'design' }],
      sources: ['export const Badge = () => null'],
    });

    expect(result).toEqual({ components: [], tokens: {}, referencedInSource: [] });
  });

  it('ranks likely matches first, then shared words, then edits', () => {
    const names = ['Chip', 'ProductCard', 'Cards', 'Card List'].map((name) => ({
      name,
      nameKey: simplifyNameForComparison(name),
    }));
    expect(
      rankComponentsByName(names, 'Card').map((match) => [match.component.name, match.edits, match.sharedWords]),
    ).toEqual([
      ['Cards', 0, 0],
      ['Card List', 4, 1],
      ['ProductCard', 7, 1],
      ['Chip', 3, 0],
    ]);
  });
});
