import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { IndexedEvidenceReader } from '../src/source-evidence/indexed-evidence/read.js';
import { writeIndexedEvidence } from '../src/source-evidence/indexed-evidence/write.js';
import { readEvidenceBatch } from '../src/source-evidence/indexed-evidence/read.js';

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true }));
});
function fixture(input: Record<string, unknown>) {
  const directory = mkdtempSync(join(tmpdir(), 'evidence-pages-'));
  directories.push(directory);
  const result = writeIndexedEvidence({ directory, input });
  return { directory, result };
}
function forbidWholeRecordParsing() {
  const original = JSON.parse;
  return vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    if (Buffer.byteLength(text) > 65536) throw new Error('Whole record parsing forbidden');
    return original(text, reviver);
  });
}

it('reads array and object pages without parsing their complete giant records', () => {
  const values = Array.from({ length: 20000 }, (_, i) => `value-${i}`);
  const { directory } = fixture({ values, fields: Object.fromEntries(values.map((value, i) => [`key-${i}`, value])) });
  const reader = new IndexedEvidenceReader(directory);
  try {
    forbidWholeRecordParsing();
    expect(reader.list('/values', 19998, 2)).toMatchObject({
      total: 20000,
      nextOffset: null,
      entries: [
        { key: '19998', value: 'value-19998' },
        { key: '19999', value: 'value-19999' },
      ],
    });
    expect(reader.list('/fields', 19999, 1)).toMatchObject({
      total: 20000,
      entries: [{ key: 'key-19999', value: 'value-19999' }],
    });
    expect(reader.exact('/fields/key-19999')).toBe('value-19999');
  } finally {
    reader.close();
  }
});

it('reads source excerpts without hydrating an entire long captured file', () => {
  const content = Array.from({ length: 30000 }, (_, i) => `line-${i + 1}`).join('\n');
  const { directory } = fixture({
    file: { content, ranges: [{ startLine: 1, endLine: 30000 }], coverage: 'complete', partial: false },
  });
  const reader = new IndexedEvidenceReader(directory);
  try {
    forbidWholeRecordParsing();
    expect(reader.source('/file', 29999, 30000)).toMatchObject({
      complete: true,
      ranges: [{ startLine: 29999, endLine: 30000, text: 'line-29999\nline-30000' }],
    });
  } finally {
    reader.close();
  }
});

it('bounds response pages even when callers request every child and exposes continuation', () => {
  const { directory } = fixture({ values: Array.from({ length: 400 }, () => 'x'.repeat(8000)) });
  const reader = new IndexedEvidenceReader(directory);
  try {
    const page = reader.list('/values', 0, 400) as { nextOffset: number; complete: boolean; entries: unknown[] };
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024 * 1024);
    expect(page.nextOffset).toBeGreaterThan(0);
    expect(page.nextOffset).toBeLessThan(400);
    expect(page.complete).toBe(false);
    let offset = page.nextOffset;
    let count = page.entries.length;
    while (offset !== null) {
      const next = reader.list('/values', offset, 400) as typeof page;
      count += next.entries.length;
      offset = next.nextOffset;
    }
    expect(count).toBe(400);
  } finally {
    reader.close();
  }
});

it('verifies bytes outside the requested page and fails after post-read mutation', () => {
  const { directory } = fixture({ values: Array.from({ length: 20000 }, (_, i) => `value-${i}`) });
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(reader.list('/values', 0, 1)).toMatchObject({ entries: [{ value: 'value-0' }] });
    const path = join(directory, 'records.jsonl');
    const bytes = readFileSync(path);
    const changed = Buffer.from(bytes);
    const position = changed.indexOf('value-19999');
    changed[position] = 'V'.charCodeAt(0);
    chmodSync(path, 0o600);
    writeFileSync(path, changed);
    expect(() => reader.list('/values', 0, 1)).toThrow(/Changed evidence record/);
  } finally {
    reader.close();
  }
});

it('streams logical record output and preserves established bytes and digest', () => {
  const input = { text: 'a'.repeat(10000), items: [{ key: 'one' }, { key: 'one' }], nested: { 'escaped/key': false } };
  const { directory, result } = fixture(input);
  expect(result.digest).toBe('fed6d4cc92d4d77b6b42763a3d0861c680ab851dd4a588a5d057507659181bb3');
  expect(
    createHash('sha256')
      .update(readFileSync(join(directory, 'records.jsonl')))
      .digest('hex'),
  ).toBe('ce84761b0e23514161b60bcaebebde82f13dd4087a7321e63b3dc7b354663f7a');
});

it('streams giant scalar hashes without whole-value stringification and preserves escaped text', () => {
  const stringify = JSON.stringify;
  const spy = vi.spyOn(JSON, 'stringify').mockImplementation((value: unknown) => {
    if (typeof value === 'string' && value.length > 65536) throw new Error('Whole scalar stringification forbidden');
    if (Array.isArray(value) && value.length > 256) throw new Error('Whole array stringification forbidden');
    return stringify(value);
  });
  const text = '"\\\n😀\ud800'.repeat(30000);
  const { directory } = fixture({ text, values: Array.from({ length: 20000 }, (_, i) => i) });
  spy.mockRestore();
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(reader.exact('/text')).toBe(text);
  } finally {
    reader.close();
  }
});

it('paginates a giant single source line without losing any escaped characters', () => {
  const text = '"\\\t😀'.repeat(150000);
  const { directory } = fixture({
    file: { content: text, ranges: [{ startLine: 1, endLine: 1 }], coverage: 'complete', partial: false },
  });
  const reader = new IndexedEvidenceReader(directory);
  try {
    forbidWholeRecordParsing();
    let offset = 0;
    let restored = '';
    let pages = 0;
    while (true) {
      const page = reader.source('/file', 1, 1, offset) as {
        ranges: Array<{ text: string }>;
        nextOffset?: number | null;
        complete: boolean;
      };
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024 * 1024);
      restored += page.ranges.map((range) => range.text).join('');
      pages++;
      if (page.nextOffset == null) {
        expect(page.complete).toBe(true);
        break;
      }
      expect(page.complete).toBe(false);
      expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
      expect(pages).toBeLessThan(30);
    }
    expect(restored).toBe(text);
    expect(pages).toBeGreaterThan(1);
  } finally {
    reader.close();
  }
});

it('keeps undefined, sparse-array and surrogate serialization semantics', () => {
  const sparse: unknown[] = [undefined, null];
  sparse.length = 4;
  const text = 'x'.repeat(8191) + '😀' + '\ud800';
  const { directory } = fixture({ missing: undefined, sparse, text });
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(reader.exact('')).toEqual({ sparse: [null, null, null, null], text });
  } finally {
    reader.close();
  }
});

it('cancels before opening records and cleans unfinished writer resources without publication', () => {
  const controller = new AbortController();
  controller.abort(new Error('stop evidence'));
  const { directory } = fixture({ value: 1 });
  expect(() => new IndexedEvidenceReader(directory, controller.signal)).toThrow('stop evidence');
  const incomplete = mkdtempSync(join(tmpdir(), 'evidence-cancelled-'));
  directories.push(incomplete);
  expect(() => writeIndexedEvidence({ directory: incomplete, input: { value: 1 }, signal: controller.signal })).toThrow(
    'stop evidence',
  );
  expect(() => readFileSync(join(incomplete, 'manifest.json'))).toThrow();
  expect(() => readFileSync(join(incomplete, '.record-writing.sqlite'))).toThrow();
});

it('summarizes giant child records in bounded input pages while scanning graph nodes incrementally', () => {
  const nodes = Array.from({ length: 12000 }, (_, i) => ({
    id: `node-${i}`,
    edges: i === 11999 ? Array.from({ length: 20000 }, () => 'edge') : [],
  }));
  const { directory } = fixture({
    component: { sourceCandidates: [{ name: 'value', facts: { sourceGraph: { rootId: 'node-11999', nodes } } }] },
  });
  const reader = new IndexedEvidenceReader(directory);
  try {
    forbidWholeRecordParsing();
    const result = reader.inputs('/component') as {
      inputs: Array<{ rootNode: { id: string; edges: { unread: boolean } } }>;
    };
    expect(result.inputs[0]?.rootNode).toMatchObject({ id: 'node-11999', edges: { unread: true } });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024 * 1024);
  } finally {
    reader.close();
  }
});

it('preserves complete source coverage when saved ranges arrive out of order', () => {
  const { directory } = fixture({
    file: {
      ranges: [
        { startLine: 3, endLine: 4, text: 'three\nfour' },
        { startLine: 1, endLine: 2, text: 'one\ntwo' },
      ],
    },
  });
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(reader.source('/file', 1, 4)).toMatchObject({ complete: true, gaps: [] });
  } finally {
    reader.close();
  }
});

it('keeps exact oversized object keys compatible and rejects them recoverably on bounded pages', () => {
  const key = 'k'.repeat(70000);
  const { directory } = fixture({ object: { [key]: 'saved' } });
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(reader.exact('/object')).toEqual({ [key]: 'saved' });
    expect(() => reader.list('/object')).toThrow('Evidence entry exceeds bounded token size');
  } finally {
    reader.close();
  }
});

it('cancels an active reader and an interrupted writer without publishing partial evidence', () => {
  const { directory } = fixture({ values: Array.from({ length: 20000 }, (_, i) => i) });
  const controller = new AbortController();
  const reader = new IndexedEvidenceReader(directory, controller.signal);
  controller.abort(new Error('stop active read'));
  try {
    expect(() => reader.list('/values')).toThrow('stop active read');
  } finally {
    reader.close();
  }
  const writing = new AbortController();
  const incomplete = mkdtempSync(join(tmpdir(), 'evidence-active-cancel-'));
  directories.push(incomplete);
  const nested = {
    get value() {
      writing.abort(new Error('stop active write'));
      return 1;
    },
  };
  expect(() => writeIndexedEvidence({ directory: incomplete, input: { nested }, signal: writing.signal })).toThrow(
    'stop active write',
  );
  expect(() => readFileSync(join(incomplete, 'manifest.json'))).toThrow();
  expect(() => readFileSync(join(incomplete, '.record-writing.sqlite'))).toThrow();
});

it('preserves first-match root selection while authenticating every graph node', () => {
  const { directory } = fixture({
    component: {
      sourceCandidates: [
        {
          name: 'value',
          facts: {
            sourceGraph: {
              rootId: 'root',
              nodes: [
                { id: 'root', marker: 'first' },
                { id: 'root', marker: 'second' },
              ],
            },
          },
        },
      ],
    },
  });
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(reader.inputs('/component')).toMatchObject({ inputs: [{ rootNode: { marker: 'first' } }] });
  } finally {
    reader.close();
  }
});

it('accepts explicit source continuation through the shared named-operation adapter', () => {
  const text = 'x'.repeat(1000000);
  const { directory } = fixture({ file: { content: text, ranges: [{ startLine: 1, endLine: 1 }] } });
  const reader = new IndexedEvidenceReader(directory);
  try {
    const initial = reader.source('/file', 1, 1) as { nextOffset: number };
    const offset = initial.nextOffset;
    const result = readEvidenceBatch(directory, {
      operations: [{ id: 'continued', op: 'source', pointer: '/file', start: 1, end: 1, offset }],
    });
    expect(result.results[0]).toMatchObject({ ok: true, result: { offset } });
    expect(result.results[0]).toHaveProperty('result.ranges.0.text');
    expect(() =>
      readEvidenceBatch(directory, {
        operations: [{ id: 'bad', op: 'source', pointer: '/file', start: 1, end: 1, offset: -1 }],
      }),
    ).toThrow('Expected nonnegative integer');
  } finally {
    reader.close();
  }
});

it('exposes authenticated record descriptors and bounded encoded pages with original references', () => {
  const { directory } = fixture({ values: Array.from({ length: 20000 }, (_, i) => ({ index: i })) });
  const reader = new IndexedEvidenceReader(directory);
  try {
    forbidWholeRecordParsing();
    const descriptor = reader.describeRecord('/values');
    expect(descriptor).toMatchObject({ kind: 'array', count: 20000 });
    expect(descriptor.bytes).toBeGreaterThan(1024 * 1024);
    const page = reader.encodedPage('/values', 7, 2);
    expect(page).toMatchObject({ recordId: descriptor.recordId, nextOffset: 9, entries: [{ key: '7' }, { key: '8' }] });
    expect(page.entries[0]?.value).toMatchObject({ ref: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(reader.encodedRecord('/values/7')).toEqual({ kind: 'object', entries: { index: 7 } });
    expect(() => reader.encodedRecord('/values')).toThrow('Evidence record requires paging');
  } finally {
    reader.close();
  }
});

it('preserves one property read per existing encode and normalization pass', () => {
  let reads = 0;
  const nested = {
    get value() {
      return ++reads;
    },
  };
  const { directory } = fixture({ nested });
  expect(reads).toBe(2);
  const reader = new IndexedEvidenceReader(directory);
  try {
    expect(reader.exact('/nested')).toEqual({ value: 1 });
  } finally {
    reader.close();
  }
});
