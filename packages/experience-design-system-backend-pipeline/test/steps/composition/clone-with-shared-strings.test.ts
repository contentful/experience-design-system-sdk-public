import { describe, expect, it } from 'vitest';
import { cloneWithSharedStrings } from '../../../src/steps/composition/src/helpers/edges/apply-mapping.js';

describe('cloneWithSharedStrings', () => {
  it('matches structuredClone output without aliasing the input', () => {
    const shared = { binding: 'unverified' };
    const input = Object.freeze({
      list: [shared, shared, { binding: 'unverified', missing: undefined, nested: [1, null, true] }],
      ['__proto__']: { polluted: true },
      map: new Map([['a', 1]]),
    });
    const copy = cloneWithSharedStrings(input);
    expect(copy).toStrictEqual(structuredClone(input));
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(Object.isFrozen(copy)).toBe(false);
    expect(copy.list[0]).not.toBe(shared);
    expect(copy.list[0]).toBe(copy.list[1]);
    expect(copy.map).not.toBe(input.map);
  });
});
