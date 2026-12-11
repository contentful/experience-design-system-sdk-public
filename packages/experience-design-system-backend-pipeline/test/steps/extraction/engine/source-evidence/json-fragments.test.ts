import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  captureJsonFragments,
  hashCaptureJson,
} from '../../../../../src/steps/extraction/source-evidence/json-fragments.js';

function nativeDigest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

describe('capture JSON fragments', () => {
  it('preserves native property order, numeric keys, omitted optional fields, sparse arrays and shared records', () => {
    const shared = { text: 'same', nested: [true, null, -0, NaN, Infinity] };
    const value = {
      z: shared,
      12: 'twelve',
      2: 'two',
      optional: undefined,
      toJSON: 'ordinary-key',
      a: [undefined, , shared],
    };
    expect([...captureJsonFragments(value)].join('')).toBe(JSON.stringify(value));
    expect(hashCaptureJson(value)).toBe(nativeDigest(value));
  });

  it('preserves exact escaping across bounded scalar fragments and surrogate pairs', () => {
    const text = '\u0000\b\t\n\f\r"\\\u2028\u2029\ud800x\udc00🙂'.repeat(300);
    const value = { [text]: text, end: '\ud800', start: '\udc00' };
    const fragments = [...captureJsonFragments(value, 64)];
    expect(fragments.join('')).toBe(JSON.stringify(value));
    expect(fragments.every((fragment) => Buffer.byteLength(fragment, 'utf8') <= 64)).toBe(true);
    expect(hashCaptureJson(value, 64)).toBe(nativeDigest(value));
  });

  it('never sends a complete large scalar or complete record to native serialization', () => {
    const text = 'record🙂\u0000'.repeat(100_000);
    const value = { text, list: [text, text] };
    const expected = nativeDigest(value);
    const original = JSON.stringify;
    let largestScalar = 0;
    const stringify = vi.spyOn(JSON, 'stringify').mockImplementation((input: unknown) => {
      expect(typeof input === 'string' || typeof input === 'number').toBe(true);
      if (typeof input === 'string') largestScalar = Math.max(largestScalar, input.length);
      return original(input);
    });
    try {
      expect(hashCaptureJson(value)).toBe(expected);
      expect(largestScalar).toBeLessThanOrEqual(5_461);
    } finally {
      stringify.mockRestore();
    }
  });

  it('rejects cycles, bigint, accessors and custom serialization instead of hashing a different logical value', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const value of [
      cycle,
      { big: 1n },
      {
        get value() {
          return 1;
        },
      },
      {
        toJSON() {
          return 1;
        },
      },
      new Date(0),
    ])
      expect(() => hashCaptureJson(value)).toThrow(TypeError);
  });

  it('rejects invalid fragment bounds', () => {
    for (const bound of [0, 63, 65_537, NaN, 64.5]) expect(() => hashCaptureJson({}, bound)).toThrow(RangeError);
  });
});
