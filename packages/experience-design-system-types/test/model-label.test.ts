import { expect, it } from 'vitest';
import { modelLabel } from '../src/property-contract/model-label.js';

it('names a model after its owner export key and the property', () => {
  expect(modelLabel('Card', 'meta')).toBe('Card.meta');
});

it('appends the path below the property, not the property itself', () => {
  expect(modelLabel('Card', 'meta', [{ kind: 'field', key: 'author' }])).toBe('Card.meta.author');
});

it('names a nested model by its path below the property', () => {
  expect(
    modelLabel('forms/Card', 'meta', [
      { kind: 'field', key: 'author' },
      { kind: 'item', key: 0 },
      { kind: 'union', key: 1 },
      { kind: 'intersection', key: 0 },
      { kind: 'tuple', key: 2 },
      { kind: 'index', key: 'string' },
      { kind: 'field', key: 'name' },
    ]),
  ).toBe('forms/Card.meta.author[0][union:1][intersection:0][2][string].name');
});
