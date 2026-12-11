import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { writeIndexedEvidence } from '../src/source-evidence/indexed-evidence/write.js';
import { IndexedEvidenceReader } from '../src/source-evidence/indexed-evidence/read.js';

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));
function fixture(input: Record<string, unknown>) {
  const directory = mkdtempSync(join(tmpdir(), 'evidence-disk-index-'));
  directories.push(directory);
  const result = writeIndexedEvidence({ directory, input });
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  return { directory, result, manifest };
}

it('keeps record locations on disk and the manifest small as the catalog grows', () => {
  const input = { items: Array.from({ length: 10_000 }, (_, index) => ({ name: `record-${index}`, index })) };
  const { directory, result, manifest } = fixture(input);
  expect(manifest.version).toBe(2);
  expect(manifest).not.toHaveProperty('records');
  expect(manifest.recordCount).toBe(result.recordCount);
  expect(statSync(join(directory, 'manifest.json')).size).toBeLessThan(1024);
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(reader.exact('/items/9999')).toEqual(input.items[9999]);
  } finally {
    reader.close();
  }
});

it('preserves deduplication, record bytes and the logical evidence digest', () => {
  const input = { text: 'a'.repeat(10_000), items: [{ key: 'one' }, { key: 'one' }], nested: { 'escaped/key': false } };
  const { directory, result, manifest } = fixture(input);
  const bytes = readFileSync(join(directory, 'records.jsonl'));
  expect(result.digest).toBe('fed6d4cc92d4d77b6b42763a3d0861c680ab851dd4a588a5d057507659181bb3');
  expect(result.recordCount).toBe(5);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(
    'ce84761b0e23514161b60bcaebebde82f13dd4087a7321e63b3dc7b354663f7a',
  );
  expect(manifest.version).toBe(2);
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(reader.exact('')).toEqual(input);
    expect(reader.read('/items/0', 0)).toEqual(reader.read('/items/1', 0));
    expect(reader.exact('/nested/escaped~1key')).toBe(false);
  } finally {
    reader.close();
  }
});

it('reads legacy JSON manifests with the same records and exact output', () => {
  const input = { nested: { value: 'saved' }, list: [true, false, null] };
  const { directory, manifest } = fixture(input);
  if (manifest.version === 2) {
    const index = new DatabaseSync(join(directory, 'record-index.sqlite'), { readOnly: true });
    try {
      const records = Object.fromEntries(
        index
          .prepare('SELECT id, offset, bytes, kind, count FROM records')
          .all()
          .map(({ id, ...location }) => [id, location]),
      );
      chmodSync(join(directory, 'manifest.json'), 0o600);
      writeFileSync(join(directory, 'manifest.json'), JSON.stringify({ version: 1, root: manifest.root, records }));
    } finally {
      index.close();
    }
  }
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(reader.exact('')).toEqual(input);
  } finally {
    reader.close();
  }
});

it('rejects a missing disk index instead of creating an empty replacement', () => {
  const { directory } = fixture({ value: 'saved' });
  rmSync(join(directory, 'record-index.sqlite'), { force: true });
  expect(() => new IndexedEvidenceReader(directory)).toThrow();
  expect(() => statSync(join(directory, 'record-index.sqlite'))).toThrow();
});

it('rejects a redirected location because the complete record digest is still checked', () => {
  const { directory, manifest } = fixture({ child: { value: 'saved' }, other: { value: 'different' } });
  expect(manifest.version).toBe(2);
  chmodSync(join(directory, 'record-index.sqlite'), 0o600);
  const index = new DatabaseSync(join(directory, 'record-index.sqlite'));
  try {
    index.prepare('UPDATE records SET offset = 0 WHERE id = ?').run(manifest.root.ref);
  } finally {
    index.close();
  }
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(() => reader.exact('')).toThrow(/Changed|Incomplete/);
  } finally {
    reader.close();
  }
});

it('rejects unsafe record sizes before allocating a buffer', () => {
  const { directory, manifest } = fixture({ value: 'saved' });
  chmodSync(join(directory, 'record-index.sqlite'), 0o600);
  const index = new DatabaseSync(join(directory, 'record-index.sqlite'));
  try {
    index.prepare('UPDATE records SET bytes = 9007199254740992 WHERE id = ?').run(manifest.root.ref);
  } finally {
    index.close();
  }
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(() => reader.exact('')).toThrow(/Invalid evidence record location|too large/);
  } finally {
    reader.close();
  }
});

it('refuses to overwrite a published index and leaves its evidence readable', () => {
  const { directory } = fixture({ value: 'saved' });
  expect(() => writeIndexedEvidence({ directory, input: { value: 'replacement' } })).toThrow(/EEXIST/);
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(reader.exact('')).toEqual({ value: 'saved' });
  } finally {
    reader.close();
  }
});
