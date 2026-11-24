import { SourceRecordRetrievalCache } from '../../src/persistence/src/session/repositories/source-evidence-store/record-retrieval-cache.js';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { EvidenceRecordIndex, RECORD_INDEX_FILE } from '../../src/source-evidence/indexed-evidence/record-index.js';
import { StreamingEvidenceWriter } from '../../src/source-evidence/indexed-evidence/stream-write.js';
import type { EvidenceValue } from '../../src/source-evidence/indexed-evidence/types.js';
import { ExactSourceCodec } from '../../src/persistence/src/session/repositories/source-evidence-store/exact-codec.js';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true });
});
function fixture(input: Record<string, unknown>) {
  const directory = mkdtempSync(join(tmpdir(), 'record-retrieval-cache-'));
  roots.push(directory);
  const index = new EvidenceRecordIndex(directory, 'create');
  const writer = new StreamingEvidenceWriter(directory, index);
  let root: EvidenceValue;
  try {
    root = writer.encode(input);
    index.publish();
  } finally {
    writer.close();
    index.close();
  }
  chmodSync(join(directory, 'records.jsonl'), 0o400);
  chmodSync(join(directory, RECORD_INDEX_FILE), 0o400);
  vi.stubEnv('EDS_IMPORT_PROFILE_DIR', directory);
  return { directory, root, codec: new ExactSourceCodec(directory) };
}
function ends(directory: string) {
  return readdirSync(directory)
    .filter((n) => n.startsWith('spans.'))
    .flatMap((name) =>
      readFileSync(join(directory, name), 'utf8')
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s)),
    )
    .filter((event) => event.type === 'span-end');
}
it('authenticates the first five retrievals and reuses later reads without changing the digest', () => {
  const input = { children: Array.from({ length: 20 }, () => ({})) };
  const { directory, root, codec } = fixture(input);
  try {
    expect(codec.digest(root)).toBe(createHash('sha256').update(JSON.stringify(input)).digest('hex'));
  } finally {
    codec.close();
  }
  const end = ends(directory).find((event) => event.name === 'source.digest.envelope');
  expect(end.work.recordVisits).toBe(22);
  expect(end.work.recordCount).toBe(7);
  expect(end.work.lookupCount).toBe(7);
  expect(end.work.recordCacheHits).toBe(15);
  expect(end.work.recordCacheAdmissions).toBe(1);
  expect(end.work.recordCacheBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
});
it('does not let a consumer mutate admitted cached references', () => {
  const { root, codec } = fixture({ child: { link: { value: 1 } } });
  try {
    codec.withStableCache(() => {
      const child = codec.field(root, 'child')!;
      let expected = '';
      for (let read = 0; read < 5; read++) {
        const entries = [...codec.entries(child)];
        expected = (entries[0]!.value as { ref: string }).ref;
        if (read === 4) (entries[0]!.value as { ref: string }).ref = '0'.repeat(64);
      }
      expect(([...codec.entries(child)][0]!.value as { ref: string }).ref).toBe(expected);
    });
  } finally {
    codec.close();
  }
});
it('rejects changed record bytes after the cache has warmed', () => {
  const { directory, root, codec } = fixture({ children: Array.from({ length: 20 }, () => ({})) });
  try {
    codec.digest(root);
    chmodSync(join(directory, 'records.jsonl'), 0o600);
    writeFileSync(join(directory, 'records.jsonl'), 'changed');
    expect(() => codec.digest(root)).toThrow();
  } finally {
    codec.close();
  }
});
it('rejects physical changes within a stable cache scope and releases cached state', () => {
  const { directory, root, codec } = fixture({ child: {} });
  try {
    expect(() =>
      codec.withStableCache(() => {
        for (let i = 0; i < 6; i++) codec.field(root, 'child');
        chmodSync(join(directory, 'records.jsonl'), 0o600);
        writeFileSync(join(directory, 'records.jsonl'), 'changed');
      }),
    ).toThrow('physical identity');
    expect(() => codec.field(root, 'child')).toThrow();
  } finally {
    codec.close();
  }
});

it('bounds cold-frequency metadata and skips oversized or overlapping captures', () => {
  const cache = new SourceRecordRetrievalCache();
  for (let i = 0; i < 10000; i++) cache.complete(i.toString(16).padStart(64, '0'));
  expect(cache.stats().frequencyBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(cache.stats().bytes).toBe(0);
  const large = { offset: 0, bytes: 10000, count: 7000, kind: 'array' as const };
  for (const id of ['a', 'b']) for (let i = 0; i < 4; i++) cache.complete(id);
  expect(cache.candidate('a', { ...large, bytes: 65537 })).toBeUndefined();
  const first = cache.candidate('a', large)!;
  expect(first).toBeDefined();
  expect(cache.candidate('b', large)).toBeUndefined();
  cache.release(first);
  expect(cache.stats().pendingBytes).toBe(0);
});
it('rejects a cached iterator that escapes its source snapshot scope', () => {
  const { root, codec } = fixture({ child: { value: 1 } });
  try {
    let iterator!: ReturnType<ExactSourceCodec['entries']>;
    codec.withStableCache(() => {
      const child = codec.field(root, 'child')!;
      for (let i = 0; i < 5; i++) Array.from(codec.entries(child));
      iterator = codec.entries(child);
      iterator.next();
    });
    expect(() => iterator.next()).toThrow('scope');
  } finally {
    codec.close();
  }
});
it('preserves JSON fields named then and refuses asynchronous cache owners', () => {
  const { root, codec } = fixture({ then: 'a plain JSON field' });
  try {
    expect(codec.materialize(root)).toEqual({ then: 'a plain JSON field' });
    expect(() => codec.withStableCache(() => Promise.resolve(42))).toThrow('synchronous');
  } finally {
    codec.close();
  }
});
