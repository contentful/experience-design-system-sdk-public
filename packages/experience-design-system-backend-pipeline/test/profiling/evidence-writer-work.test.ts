import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { EvidenceRecordIndex } from '../../src/source-evidence/indexed-evidence/record-index.js';
import { StreamingEvidenceWriter } from '../../src/source-evidence/indexed-evidence/stream-write.js';
import { EvidencePreprocessing } from '../../src/source-evidence/indexed-evidence/preprocessing.js';
import { currentImportWorkTiming } from '../../src/profiling/work-timing.js';

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true }));
});
function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'evidence-writer-work-'));
  directories.push(path);
  return path;
}
function run(profile: boolean) {
  const path = directory();
  vi.stubEnv('EDS_IMPORT_PROFILE_DIR', profile ? path : '');
  const index = new EvidenceRecordIndex(path, 'create');
  const writer = new StreamingEvidenceWriter(path, index);
  let accesses = 0;
  const child = {
    get value() {
      accesses++;
      return 'same';
    },
  };
  const value = { first: child, second: child, large: 'x'.repeat(9000) };
  try {
    const root = writer.profile('evidence.encoding', () => writer.encode(value));
    const digest = writer.profile('evidence.digest', () => writer.normalized(value));
    index.publish();
    writer.close();
    const rows = readdirSync(path)
      .filter((file) => file.startsWith('spans.'))
      .flatMap((file) =>
        readFileSync(join(path, file), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
      );
    return { root, digest, accesses, bytes: readFileSync(join(path, 'records.jsonl')), rows };
  } finally {
    index.close();
  }
}
it('records bounded work totals and duplicate encoding without reading getters again', () => {
  const disabled = run(false),
    enabled = run(true);
  expect(enabled.root).toEqual(disabled.root);
  expect(enabled.digest).toBe(disabled.digest);
  expect(enabled.bytes).toEqual(disabled.bytes);
  expect(enabled.accesses).toBe(disabled.accesses);
  expect(disabled.rows).toEqual([]);
  const encoding = enabled.rows.find((row) => row.type === 'span-end' && row.name === 'evidence.encoding');
  expect(encoding.status).toBe('success');
  expect(encoding.work.duplicateRecords).toBeGreaterThan(0);
  expect(encoding.work.valueReads).toBeGreaterThan(0);
  expect(encoding.work.recordHashMs).toBeGreaterThanOrEqual(0);
  expect(Object.keys(encoding.work).length).toBeLessThan(30);
  const digest = enabled.rows.find((row) => row.type === 'span-end' && row.name === 'evidence.digest');
  expect(digest.work.valueReads).toBeGreaterThan(0);
  expect(digest.work.logicalHashMs).toBeGreaterThanOrEqual(0);
});
it('records an error while preserving cyclic-input rejection', () => {
  const path = directory();
  vi.stubEnv('EDS_IMPORT_PROFILE_DIR', path);
  const index = new EvidenceRecordIndex(path, 'create');
  const writer = new StreamingEvidenceWriter(path, index);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  try {
    expect(() => writer.profile('evidence.encoding', () => writer.encode(cyclic))).toThrow('Cyclic evidence');
  } finally {
    writer.close();
    index.close();
  }
  const rows = readdirSync(path)
    .filter((file) => file.startsWith('spans.'))
    .flatMap((file) =>
      readFileSync(join(path, file), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    );
  expect(rows.find((row) => row.type === 'span-end').status).toBe('error');
  expect(currentImportWorkTiming()).toBeUndefined();
});

it('separates lazy derived-node retrieval and decoding from traversal in both passes', () => {
  const path = directory();
  vi.stubEnv('EDS_IMPORT_PROFILE_DIR', path);
  const index = new EvidenceRecordIndex(path, 'create');
  const writer = new StreamingEvidenceWriter(path, index);
  const preprocessing = new EvidencePreprocessing(path);
  try {
    preprocessing.appendTree('components', 0, { props: [{ name: 'title' }] });
    const input = { components: preprocessing.treeArray('components', 1) };
    writer.profile('evidence.encoding', () => writer.encode(input));
    writer.profile('evidence.digest', () => writer.normalized(input));
  } finally {
    writer.close();
    index.close();
    preprocessing.close();
  }
  const rows = readdirSync(path)
    .filter((file) => file.startsWith('spans.'))
    .flatMap((file) =>
      readFileSync(join(path, file), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    );
  const ends = rows.filter((row) => row.type === 'span-end');
  expect(ends).toHaveLength(2);
  for (const row of ends) {
    expect(row.work.derivedTreeReads).toBeGreaterThan(0);
    expect(row.work.derivedDecodeMs).toBeGreaterThanOrEqual(0);
  }
  expect(ends[1].work.derivedTreeCacheHits).toBeGreaterThan(0);
  expect(currentImportWorkTiming()).toBeUndefined();
});
