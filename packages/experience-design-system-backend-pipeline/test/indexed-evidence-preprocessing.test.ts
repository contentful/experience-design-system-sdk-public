import { afterEach, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvidencePreprocessing } from '../src/source-evidence/indexed-evidence/preprocessing.js';
import { writePreparedEvidence } from '../src/source-evidence/indexed-evidence/write.js';
import { IndexedEvidenceReader } from '../src/source-evidence/indexed-evidence/read.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function directory() {
  const root = mkdtempSync(join(tmpdir(), 'prepared-values-'));
  roots.push(root);
  return root;
}

it('reads a produced graph once and preserves encoded bytes, digest and catalog through repeated traversals', () => {
  const root = directory();
  const before = join(root, 'before'),
    after = join(root, 'after');
  mkdirSync(before);
  mkdirSync(after);
  const component = {
    name: 'Surface',
    source: 'surface.tsx',
    component_id: 'surface',
    props: [{ name: 'label' }],
    slots: [],
    nested: { tree: 123, empty: {}, absent: undefined },
    text: '\ud800' + 'x'.repeat(2_200_000) + '\udfff',
  };
  let reads = 0;
  const produced = Object.defineProperty({ ...component }, 'nested', {
    enumerable: true,
    get: () => {
      reads++;
      return component.nested;
    },
  });
  const spool = new EvidencePreprocessing(after);
  try {
    spool.appendTree('components', 0, produced);
    const values = spool.treeArray('components', 1);
    const expected = writePreparedEvidence({ directory: before, input: {} }, { components: [component] });
    const actual = writePreparedEvidence({ directory: after, input: {} }, { components: values });
    expect(reads).toBe(1);
    expect(actual.digest).toBe(expected.digest);
    expect(readFileSync(join(after, 'records.jsonl'))).toEqual(readFileSync(join(before, 'records.jsonl')));
    expect(actual.index.components).toEqual(expected.index.components);
    const reader = new IndexedEvidenceReader(after);
    try {
      expect(reader.exact('/components/0/nested')).toEqual({ tree: 123, empty: {} });
    } finally {
      reader.close();
    }
  } finally {
    spool.close();
  }
  expect(existsSync(join(after, '.evidence-preprocessing.sqlite'))).toBe(false);
});

it('keeps owners larger than a single serialization unit on disk and isolates mutations between reads', () => {
  const root = directory();
  const spool = new EvidencePreprocessing(root);
  const value = { items: Array.from({ length: 5 }, () => ({ text: 'x'.repeat(2_200_000) })) };
  try {
    spool.appendTree('owners', 0, value);
    const values = spool.treeArray('owners', 1) as Array<typeof value>;
    const first = values[0]!;
    Object.defineProperty(first.items[0], 'text', { value: 'changed' });
    expect(values[0]!.items[0]!.text).toBe(value.items[0]!.text);
    expect(values[0]!.items).toHaveLength(5);
  } finally {
    spool.close();
  }
});

it('refuses cycles, bounded-depth overflow and cancellation without publishing success', () => {
  const root = directory();
  const controller = new AbortController();
  const spool = new EvidencePreprocessing(root, controller.signal);
  try {
    const cycle: { child?: unknown } = {};
    cycle.child = cycle;
    expect(() => spool.appendTree('owners', 0, cycle)).toThrow('Cyclic evidence');
    let nested: unknown = null;
    for (let i = 0; i < 140; i++) nested = { child: nested };
    expect(() => spool.appendTree('owners', 0, nested)).toThrow('Evidence depth');
    spool.appendTree('owners', 0, { name: 'Surface' });
    const values = spool.treeArray('owners', 1);
    controller.abort(new Error('cancel preparation'));
    expect(() => values[0]).toThrow('cancel preparation');
  } finally {
    spool.close();
  }
});

it('chunks escaped text without introducing a whole-value JSON allocation limit', () => {
  const root = directory();
  const spool = new EvidencePreprocessing(root);
  const text = '\u0000'.repeat(2_000_000);
  try {
    spool.appendTree('owners', 0, { text });
    expect((spool.treeArray('owners', 1)[0] as { text: string }).text).toBe(text);
  } finally {
    spool.close();
  }
});
