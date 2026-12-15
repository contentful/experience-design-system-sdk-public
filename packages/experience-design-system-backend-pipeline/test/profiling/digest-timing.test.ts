import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { writeIndexedEvidence } from '../../src/source-evidence/indexed-evidence/write.js';
import { ExactSourceCodec } from '../../src/persistence/src/session/repositories/source-evidence-store/exact-codec.js';

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});
const events = (directory: string) =>
  readdirSync(directory)
    .filter((name) => name.startsWith('spans.'))
    .flatMap((name) =>
      readFileSync(join(directory, name), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    );

it('attributes digest work without changing exact bytes, including Unicode and omitted fields', () => {
  const directory = mkdtempSync(join(tmpdir(), 'digest-timing-'));
  directories.push(directory);
  const input = { text: 'sample 😀 \"'.repeat(5000), list: [true, null, 3], digest: 'saved' };
  writeIndexedEvidence({ directory, input });
  const root = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')).root;
  vi.stubEnv('EDS_IMPORT_PROFILE_DIR', directory);
  const codec = new ExactSourceCodec(directory);
  try {
    expect(codec.digest(root)).toBe(createHash('sha256').update(JSON.stringify(input)).digest('hex'));
    const { digest: _, ...withoutDigest } = input;
    expect(codec.digest(root, 'digest')).toBe(createHash('sha256').update(JSON.stringify(withoutDigest)).digest('hex'));
  } finally {
    codec.close();
  }
  const ends = events(directory).filter((event) => event.type === 'span-end');
  expect(ends.map((event) => event.name)).toEqual(['source.digest.envelope', 'source.digest.capture']);
  for (const end of ends) {
    expect(end.status).toBe('success');
    for (const name of [
      'indexLookupMs',
      'fileReadMs',
      'recordDecodeMs',
      'recordHashMs',
      'jsonEncodeMs',
      'logicalHashMs',
      'tokenScanMs',
      'traversalMs',
      'bookkeepingMs',
      'otherMs',
    ])
      expect(end.work[name]).toBeGreaterThanOrEqual(0);
    expect(end.work.lookupCount).toBe(end.work.recordCount);
    expect(end.work.readBytes).toBeGreaterThan(0);
    expect(end.work.hashedBytes).toBeGreaterThan(0);
    expect(end.work.hashUpdates).toBeGreaterThan(0);
    expect(JSON.stringify(end)).not.toContain('sample');
  }
});

it('records failed digest work and preserves corruption rejection', () => {
  const directory = mkdtempSync(join(tmpdir(), 'digest-timing-'));
  directories.push(directory);
  writeIndexedEvidence({ directory, input: { text: 'sample' } });
  const root = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')).root;
  chmodSync(join(directory, 'records.jsonl'), 0o600);
  writeFileSync(join(directory, 'records.jsonl'), 'broken');
  vi.stubEnv('EDS_IMPORT_PROFILE_DIR', directory);
  const codec = new ExactSourceCodec(directory);
  try {
    expect(() => codec.digest(root)).toThrow();
  } finally {
    codec.close();
  }
  expect(events(directory).filter((event) => event.type === 'span-end')).toMatchObject([
    { name: 'source.digest.envelope', status: 'error' },
  ]);
});
