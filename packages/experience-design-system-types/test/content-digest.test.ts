import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';

const value = { b: [1, 'x'.repeat(200), null], a: { z: true } };
const expected = createHash('sha256')
  .update(`{"a":{"z":true},"b":[1,${JSON.stringify('x'.repeat(200))},null]}`)
  .digest('hex');

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

it('hashes canonical JSON with node:crypto', async () => {
  const { contentDigest } = await import('../src/property-contract/content-digest.js');
  expect(contentDigest(value)).toBe(expected);
});

it('hashes canonical JSON to the same digest without node:crypto', async () => {
  const builtin = process.getBuiltinModule.bind(process);
  vi.spyOn(process, 'getBuiltinModule').mockImplementation(((name: string) =>
    name === 'node:crypto' ? undefined : builtin(name)) as typeof process.getBuiltinModule);
  vi.resetModules();
  const { contentDigest } = await import('../src/property-contract/content-digest.js');
  expect(process.getBuiltinModule).toHaveBeenCalledWith('node:crypto');
  expect(contentDigest(value)).toBe(expected);
});
