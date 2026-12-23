import { describe, expect, it } from 'vitest';
import { rankComponentsByName } from '../../src/source-evidence/indexed-evidence/rank-components-by-name.js';
import { simplifyNameForComparison } from '../../src/steps/generation/src/helpers/existing-entities/simplify-name-for-comparison.js';

describe('rankComponentsByName', () => {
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
