import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildComponentEvidence } from '../src/agents/prompts/helpers/build-component-evidence.js';
import { EvidencePreprocessing } from '../src/source-evidence/indexed-evidence/preprocessing.js';
import { PromptCatalogWriter } from '../src/source-evidence/indexed-evidence/prompt-catalog.js';
import { afterEach, expect, it, vi } from 'vitest';
import {
  IndexedEvidenceReader,
  readEvidenceBatch,
  runEvidenceReader,
} from '../src/source-evidence/indexed-evidence/read.js';
import { writeIndexedEvidence } from '../src/source-evidence/indexed-evidence/write.js';

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true }));
});
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'evidence-catalog-'));
  directories.push(path);
  return path;
}
function fixture(count = 200) {
  const path = directory();
  const components = Array.from({ length: count }, (_, i) => ({
    name: `Item${i}`,
    source: `item-${i}.tsx`,
    component_id: `item-${i}`,
  }));
  const files = Array.from({ length: count }, (_, i) => ({
    fileId: `file-${i}`,
    path: `item-${i}.tsx`,
    canonicalPath: `item-${i}.tsx`,
    coverage: 'complete',
    partial: false,
    ranges: [],
  }));
  const result = writeIndexedEvidence({ directory: path, input: { components, sourceInput: { files } } });
  return { path, result, components, files };
}

it('keeps initial context bounded and labels the complete unread inventories', () => {
  const { result } = fixture(2000);
  expect(Buffer.byteLength(JSON.stringify(result.index))).toBeLessThanOrEqual(65536);
  expect(result.index.format).toBe('indexed-immutable-evidence-v2');
  expect(result.index.components).toMatchObject({
    pointer: '/components',
    total: 2000,
    nextOffset: 20,
    unread: 1980,
    complete: false,
  });
  expect(result.index.files).toMatchObject({
    pointer: '/files',
    total: 2000,
    nextOffset: 20,
    unread: 1980,
    complete: false,
  });
});

it('returns every component and file in canonical order through authenticated pages', () => {
  const { path, components, files } = fixture();
  const reader = new IndexedEvidenceReader(path);
  try {
    for (const [pointer, expected] of [
      ['/components', components],
      ['/files', files],
    ] as const) {
      let offset: number | null = 0;
      const collected: Array<Record<string, unknown>> = [];
      while (offset !== null) {
        const page = reader.catalog(pointer, offset, 17);
        expect(page.total).toBe(expected.length);
        expect(page.entries.length).toBeLessThanOrEqual(17);
        collected.push(...page.entries);
        offset = page.nextOffset;
      }
      expect(collected.map((entry) => (pointer === '/components' ? entry.name : entry.fileId))).toEqual(
        expected.map((entry) => ('name' in entry ? entry.name : entry.fileId)),
      );
    }
  } finally {
    reader.close();
  }
});

it('pages all definition relationships without collecting them in a component row', () => {
  const path = directory();
  const files = Array.from({ length: 240 }, (_, i) => ({
    fileId: `file-${i}`,
    path: `file-${i}.tsx`,
    ranges: [],
    componentRefs: [{ componentId: 'owner', roles: ['definition'] }],
  }));
  const result = writeIndexedEvidence({
    directory: path,
    input: { components: [{ name: 'Owner', source: 'file-0.tsx', component_id: 'owner' }], sourceInput: { files } },
  });
  const reader = new IndexedEvidenceReader(path);
  try {
    const component = reader.catalog('/components').entries[0]!;
    expect(component.definitions).toMatchObject({
      pointer: '/components/0/definitions',
      total: 240,
      unread: 240,
      nextOffset: 0,
    });
    expect(reader.catalog('/components/0/definitions', 230, 20)).toMatchObject({
      total: 240,
      nextOffset: null,
      entries: files.slice(230).map((file, i) => ({ fileId: file.fileId, pointer: `/sourceInput/files/${230 + i}` })),
    });
    expect(Buffer.byteLength(JSON.stringify(result.index))).toBeLessThanOrEqual(65536);
  } finally {
    reader.close();
  }
});

it('authenticates catalog bytes outside the page and rejects mutation after a successful read', () => {
  const { path } = fixture();
  const reader = new IndexedEvidenceReader(path);
  try {
    expect(reader.catalog('/components', 0, 1).entries).toHaveLength(1);
    const catalogPath = join(path, 'prompt-catalog.sqlite');
    chmodSync(catalogPath, 0o600);
    const db = new DatabaseSync(catalogPath);
    db.prepare('UPDATE entries SET payload=? WHERE catalog=? AND ordinal=?').run(
      '{"name":"Changed"}',
      '/components',
      199,
    );
    db.close();
    expect(() => reader.catalog('/components', 0, 1)).toThrow(/Changed evidence catalog/);
  } finally {
    reader.close();
  }
});

it('wires named and batch catalog operations with strict offsets and limits', () => {
  const { path } = fixture();
  const result = readEvidenceBatch(path, {
    operations: [{ id: 'page', op: 'catalog', pointer: '/components', offset: 195, limit: 20 }],
  });
  expect(result.results[0]).toMatchObject({
    ok: true,
    result: {
      total: 200,
      nextOffset: null,
      entries: [
        { name: 'Item195' },
        { name: 'Item196' },
        { name: 'Item197' },
        { name: 'Item198' },
        { name: 'Item199' },
      ],
    },
  });
  expect(() =>
    readEvidenceBatch(path, { operations: [{ id: 'bad', op: 'catalog', pointer: '/components', offset: -1 }] }),
  ).toThrow(/nonnegative/);
});

it('refuses giant legacy inline data before JSON parsing and leaves no published artifact', () => {
  const path = directory();
  const inline = '[' + ' '.repeat(9 * 1024 * 1024) + ']';
  const parse = vi.spyOn(JSON, 'parse');
  expect(() => writeIndexedEvidence({ directory: path, input: {}, rawComponentsInline: inline })).toThrow(
    /inline.*bounded|bounded.*inline/i,
  );
  expect(parse).not.toHaveBeenCalled();
  expect(() => readFileSync(join(path, 'manifest.json'))).toThrow();
});

it('refuses excessive nesting and cycles recoverably without publishing a success manifest', () => {
  const path = directory();
  let nested: Record<string, unknown> = {};
  for (let i = 0; i < 160; i++) nested = { child: nested };
  expect(() => writeIndexedEvidence({ directory: path, input: nested })).toThrow(/depth.*bounded|bounded.*depth/i);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  expect(() => writeIndexedEvidence({ directory: directory(), input: cyclic })).toThrow(/cyclic/i);
});

it('checks cancellation before allocating or reading catalog pages', () => {
  const { path } = fixture();
  const controller = new AbortController();
  const reader = new IndexedEvidenceReader(path, controller.signal);
  controller.abort(new Error('stop catalog'));
  try {
    expect(() => reader.catalog('/components')).toThrow('stop catalog');
  } finally {
    reader.close();
  }
});

it('preserves version-one and pre-catalog version-two evidence reads with explicit catalog unavailability', () => {
  const { path } = fixture();
  const manifestPath = join(path, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  delete manifest.catalog;
  chmodSync(manifestPath, 0o600);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const reader = new IndexedEvidenceReader(path);
  try {
    expect(reader.exact('/components/0/name')).toBe('Item0');
    expect(() => reader.catalog('/components')).toThrow(/catalog unavailable/i);
  } finally {
    reader.close();
  }
});

it('keeps derived arrays on disk while preserving canonical evidence and candidate-free omission semantics', () => {
  const rawComponents = Array.from({ length: 1200 }, (_, i) => ({
    name: `Item${i}`,
    source: `item-${i}.tsx`,
    component_id: `item-${i}`,
    sourcePath: `item-${i}.tsx`,
    framework: 'react' as const,
    props: [],
    slots: [],
  }));
  for (const candidateFree of [false, true]) {
    const path = directory();
    const result = writeIndexedEvidence({ directory: path, input: {}, rawComponents, candidateFree });
    const reader = new IndexedEvidenceReader(path);
    try {
      expect(reader.exact('/components')).toEqual(
        candidateFree
          ? rawComponents.map(({ name, source, component_id, sourcePath, framework }) => ({
              name,
              source,
              component_id,
              sourcePath,
              framework,
            }))
          : rawComponents,
      );
      if (candidateFree) {
        expect(reader.exact('/omittedComponentFacts')).toBe(0);
        expect(() => reader.exact('/componentEvidence')).toThrow();
      } else
        expect(reader.exact('/componentEvidence')).toEqual(buildComponentEvidence(rawComponents, 'caller-provided'));
      expect(result.index.components).toMatchObject({ total: 1200, unread: 1180 });
      expect(() => readFileSync(join(path, '.evidence-preprocessing.sqlite'))).toThrow();
    } finally {
      reader.close();
    }
  }
});

it('refuses giant indivisible structured components before deriving or serializing their facts', () => {
  const path = directory();
  const rawComponents = [
    {
      name: 'Large',
      source: 'large.tsx',
      sourcePath: 'x'.repeat(5 * 1024 * 1024),
      framework: 'react' as const,
      props: [],
      slots: [],
    },
  ];
  expect(() => writeIndexedEvidence({ directory: path, input: {}, rawComponents })).toThrow(
    /preprocessing exceeds bounded/,
  );
  expect(() => readFileSync(join(path, 'manifest.json'))).toThrow();
  expect(() => readFileSync(join(path, '.evidence-preprocessing.sqlite'))).toThrow();
});

it('pages giant requested limits within the fixed catalog response budget and discloses byte-limited continuation', () => {
  const path = directory();
  const components = Array.from({ length: 90 }, (_, i) => ({ name: 'x'.repeat(3000) + i, source: `item-${i}.tsx` }));
  const result = writeIndexedEvidence({ directory: path, input: { components } });
  expect(Buffer.byteLength(JSON.stringify(result.index))).toBeLessThanOrEqual(65536);
  const reader = new IndexedEvidenceReader(path);
  try {
    const page = reader.catalog('/components', 0, Number.MAX_SAFE_INTEGER);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(65536);
    expect(page.entries.length).toBeLessThan(90);
    expect(page.nextOffset).toBe(page.entries.length);
    expect(page.unread).toBe(90 - page.entries.length);
  } finally {
    reader.close();
  }
});

it('keeps lazy arrays indistinguishable to canonical traversal without retaining a generated index map', () => {
  const path = directory();
  const spool = new EvidencePreprocessing(path);
  try {
    spool.append('values', 0, { one: 1 });
    spool.append('values', 1, { two: 2 });
    const array = spool.array('values', 2);
    expect(Array.isArray(array)).toBe(true);
    expect(0 in array).toBe(true);
    expect(1 in array).toBe(true);
    expect(2 in array).toBe(false);
    expect(array[0]).toEqual({ one: 1 });
    expect(array[1]).toEqual({ two: 2 });
    expect(Object.keys(array)).toEqual([]);
  } finally {
    spool.close();
  }
});

it('executes positional catalog pages through the same named request validation without changing legacy source syntax', () => {
  const { path } = fixture(40);
  expect(runEvidenceReader([path, 'catalog', '/components', '38', '2'])).toMatchObject({
    total: 40,
    offset: 38,
    nextOffset: null,
    entries: [{ name: 'Item38' }, { name: 'Item39' }],
  });
  expect(() => runEvidenceReader([path, 'catalog', '/components', '0', '0'])).toThrow(/positive/);
});

it('does not decode unrelated captured files again for each canonical omission proof', () => {
  const path = directory();
  const components = Array.from({ length: 20 }, (_, i) => ({
    name: `Item${i}`,
    source: 'selected.tsx',
    sourcePath: 'selected.tsx',
    framework: 'react',
    sourceEvidenceReadStatus: 'available',
    componentEvidenceReadStatus: 'available',
    componentFacts: {
      sourceObservations: {
        componentDeclarationId: 'declaration',
        fieldSemantics: {
          componentDeclarationId: 'declaration',
          source: { canonicalPath: 'selected.tsx' },
        },
      },
    },
  }));
  const files = Array.from({ length: 200 }, (_, i) => ({
    fileId: `file-${i}`,
    path: i ? `unrelated-${i}.tsx` : 'selected.tsx',
    coverage: 'complete-within-declared-bound',
    ranges: [{ startLine: 1, endLine: 1, text: 'captured text' }],
  }));
  const originalParse = JSON.parse;
  let capturedDecodes = 0;
  vi.spyOn(JSON, 'parse').mockImplementation((text: string) => {
    if (text.includes('"canonicalPath"') && text.includes('"content"')) capturedDecodes++;
    return originalParse(text);
  });
  writeIndexedEvidence({ directory: path, input: { components, sourceInput: { files, components: [] } } });
  expect(capturedDecodes).toBeLessThanOrEqual(components.length * 2);
  const reader = new IndexedEvidenceReader(path);
  try {
    expect(reader.exact('/inputOmissionProofs')).toEqual([]);
  } finally {
    reader.close();
  }
});

it('bounds prepared-statement metadata as catalog cardinality grows and retains duplicate-path ambiguity', () => {
  const path = directory();
  const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
  const spool = new EvidencePreprocessing(path);
  const catalog = new PromptCatalogWriter(path);
  try {
    for (let i = 0; i < 1000; i++) {
      spool.append('values', i, { fileId: `file-${i}`, canonicalPath: 'same.tsx' }, 'same.tsx');
      catalog.component(i, { name: `Item${i}`, source: `item-${i}.tsx` });
    }
    expect(spool.matchingFiles('values', 'same.tsx')).toEqual([
      { fileId: 'file-0', canonicalPath: 'same.tsx' },
      { fileId: 'file-1', canonicalPath: 'same.tsx' },
    ]);
    expect(spool.array('values', 1000)[999]).toEqual({ fileId: 'file-999', canonicalPath: 'same.tsx' });
    expect(prepare.mock.calls.length).toBeLessThan(20);
    catalog.publish();
  } finally {
    spool.close();
    catalog.close();
  }
});
