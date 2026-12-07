import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { contentDigest } from '@contentful/experience-design-system-types';
import { backendContentDigest } from '../../src/helpers/content-digest.js';

let directory: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

it('preserves canonical persisted identities across key order, aliases, Unicode and numeric boundaries', () => {
  const alias = { text: 'é😀\ud800', number: -0 };
  const values = [null, true, '', -0, 1e-7, Number.MAX_SAFE_INTEGER, { z: alias, a: [alias, null] }];
  for (const value of values) expect(backendContentDigest(value)).toBe(contentDigest(value));
  expect(backendContentDigest({ z: 1, a: 2 })).toBe(backendContentDigest({ a: 2, z: 1 }));
});

it('rejects the same non-JSON values without reading accessors', () => {
  const read = vi.fn(() => 'unexpected');
  const accessor = Object.defineProperty({}, 'value', { enumerable: true, get: read });
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (const value of [undefined, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, new Date(), accessor, cycle, [, 1]]) {
    expect(() => backendContentDigest(value)).toThrow();
  }
  expect(read).not.toHaveBeenCalled();
});

it('records validation, canonical encoding and native hashing separately without retaining evidence', () => {
  directory = mkdtempSync(join(tmpdir(), 'native-content-digest-'));
  vi.stubEnv('EDS_IMPORT_PROFILE_DIR', directory);
  const value = { text: 'private evidence 😀'.repeat(3000), flags: [false, true, null] };
  expect(backendContentDigest(value)).toBe(contentDigest(value));
  const events = readdirSync(directory).flatMap((file) =>
    readFileSync(join(directory!, file), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  );
  expect(events.find((event) => event.type === 'span-end')).toMatchObject({
    name: 'evidence.context.digest',
    status: 'success',
    work: {
      recordValidationMs: expect.any(Number),
      jsonEncodeMs: expect.any(Number),
      logicalHashMs: expect.any(Number),
      hashedBytes: expect.any(Number),
      hashUpdates: expect.any(Number),
    },
  });
  expect(JSON.stringify(events)).not.toContain('private evidence');
});
