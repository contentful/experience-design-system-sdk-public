import { describe, expect, it } from 'vitest';
import type { CDFComponentEntry } from '@contentful/experience-design-system-types';
import { modelFamilyOwner, replaceModelFamily } from '../../../src/tui/import/steps/09-review/review-models.js';
import type { CdfReviewEntry } from '../../../src/tui/import/steps/09-review/types.js';

const binding = (owner: string) => ({
  planId: 'p',
  componentId: owner,
  propertyId: JSON.stringify([owner, 'cta']),
  nodeId: 'n',
});
const owner = (id: string, status: CdfReviewEntry['status'] = 'needs-review'): CdfReviewEntry => ({
  componentId: id,
  key: id,
  entry: { $type: 'component', $properties: {} },
  status,
});
const model = (
  id: string,
  key: string,
  ownerId: string,
  status: CdfReviewEntry['status'] = 'needs-review',
): CdfReviewEntry => ({
  componentId: id,
  key,
  entry: { $type: 'component', $properties: {}, $model: binding(ownerId) } as CDFComponentEntry,
  status,
});

describe('review model families', () => {
  const rows = [
    owner('Card'),
    owner('Hero', 'accepted'),
    model('Model_a', 'HeroCta', 'Hero', 'accepted'),
    model('Model_b', 'HeroCtaLink', 'Hero'),
    owner('Media'),
  ];

  it('finds the owner of a model row and of an owner row with models', () => {
    expect(modelFamilyOwner(rows, rows[3]!)).toBe('Hero');
    expect(modelFamilyOwner(rows, rows[1]!)).toBe('Hero');
    expect(modelFamilyOwner(rows, rows[0]!)).toBeUndefined();
  });

  it('replaces the family in place, keeps statuses by id and drops removed models', () => {
    const next = replaceModelFamily(rows, 'Hero', [owner('Hero'), model('Model_a', 'HeroAction', 'Hero')]);
    expect(next.map((row) => [row.key, row.status])).toEqual([
      ['Card', 'needs-review'],
      ['Hero', 'accepted'],
      ['HeroAction', 'accepted'],
      ['Media', 'needs-review'],
    ]);
  });

  it('leaves the rows alone when the owner reloads with nothing', () => {
    expect(replaceModelFamily(rows, 'Hero', [])).toEqual(rows);
  });
});
