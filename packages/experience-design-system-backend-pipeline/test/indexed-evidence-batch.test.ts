import { createHash } from 'node:crypto';
import { chmodSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as readerModule from '../src/source-evidence/indexed-evidence/read.js';
import { writeIndexedEvidence } from '../src/source-evidence/indexed-evidence/write.js';
import { EVIDENCE_OPERATIONS } from '../src/source-evidence/indexed-evidence/operations.js';
import { shellArgument } from '../src/helpers/shell-argument.js';
import type { EvidenceReadRequest } from '../src/source-evidence/indexed-evidence/types.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    closeSync: vi.fn(actual.closeSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

const batchApi = readerModule;
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

function fixture(candidateFree = false) {
  const directory = mkdtempSync(join(tmpdir(), 'indexed-batch-'));
  roots.push(directory);
  const sourceCandidates = ['label', 'count'].map((name) => ({
    name,
    keyPath: [name],
    type: 'string',
    declaredRequired: true,
    sourceDefault: { expression: '"initial"', state: 'value', value: 'initial' },
    facts: {
      origin: 'own',
      certainty: 'certain',
      sourceTypeText: 'string',
      declaredRequired: true,
      declarations: [],
      advisoryShape: { $type: 'string', $required: true },
      sourceGraph: {
        schemaVersion: 1,
        rootId: `node:${name}`,
        nodes: [
          {
            id: `node:${name}`,
            keyPath: [name],
            kind: 'string',
            typeText: 'string',
            required: true,
            declarations: [],
            domain: { openness: 'open', declaredValues: [], provenance: 'compiler' },
            coverage: 'complete-within-declared-bound',
            reason: null,
          },
        ],
        coverage: 'complete-within-declared-bound',
        limits: { maxDepth: 5, maxNodes: 10, maxFields: 10 },
        omittedCount: 0,
      },
    },
  }));
  const component = {
    name: 'Surface',
    source: '/example/Surface.tsx',
    component_id: 'surface',
    props: [{ name: 'label', type: 'string' }],
    slots: [],
    sourceCandidates,
  };
  const sourceInput = {
    files: [
      {
        fileId: 'surface-file',
        path: component.source,
        componentRefs: [{ componentId: 'surface', roles: ['definition'] }],
        coverage: 'partial',
        partial: true,
        ranges: [
          { startLine: 1, endLine: 2, text: 'one\ntwo' },
          { startLine: 5, endLine: 6, text: 'five\nsix' },
        ],
      },
    ],
  };
  writeIndexedEvidence({
    directory,
    input: {
      ...(!candidateFree ? { components: [component] } : {}),
      sourceInput,
      items: [1, 2, 3],
      text: 'x'.repeat(20000),
    },
    ...(candidateFree ? { rawComponentsInline: JSON.stringify([component]), candidateFree: true } : {}),
  });
  return { directory, component, sourceCandidates };
}

const operations: EvidenceReadRequest[] = [
  { id: 'component', op: 'component', pointer: '/components/0' },
  { id: 'structure', op: 'read', pointer: '/components/0', depth: 0 },
  { id: 'exact', op: 'exact', pointer: '/components/0/sourceCandidates/0/facts/sourceGraph' },
  { id: 'list', op: 'list', pointer: '/items', offset: 1, limit: 1 },
  { id: 'inputs', op: 'inputs', pointer: '/components/0', offset: 1, limit: 1 },
  { id: 'source', op: 'source', pointer: '/sourceInput/files/0', start: 1, end: 7 },
  { id: 'candidates', op: 'candidates', pointer: '/components/0', name: 'label' },
];

describe('structured batched evidence reads', () => {
  it('returns every unchanged single-operation value in request order', () => {
    const { directory } = fixture();
    const reader = new readerModule.IndexedEvidenceReader(directory);
    let expected: unknown[];
    try {
      expected = [
        reader.component('/components/0'),
        reader.read('/components/0', 0),
        reader.exact('/components/0/sourceCandidates/0/facts/sourceGraph'),
        reader.list('/items', 1, 1),
        reader.inputs('/components/0', 1, 1),
        reader.source('/sourceInput/files/0', 1, 7),
        reader.candidates('/components/0', 'label'),
      ];
    } finally {
      reader.close();
    }
    expect(batchApi.readEvidenceBatch(directory, { operations }).results).toEqual(
      operations.map(({ id, op }, index) => ({ id, op, ok: true, result: expected[index] })),
    );
  });

  it('uses existing defaults and retains explicit incomplete pages, unread references and source gaps', () => {
    const { directory } = fixture();
    const requests = [
      { id: 'list', op: 'list', pointer: '/items', limit: 1 },
      { id: 'inputs', op: 'inputs', pointer: '/components/0', limit: 1 },
      { id: 'read', op: 'read', pointer: '' },
      { id: 'source', op: 'source', pointer: '/sourceInput/files/0', start: 1, end: 7 },
      { id: 'past-end', op: 'list', pointer: '/items', offset: 20 },
    ];
    const { results } = batchApi.readEvidenceBatch(directory, { operations: requests });
    expect(results[0]).toMatchObject({ result: { total: 3, offset: 0, nextOffset: 1, complete: false } });
    expect(results[1]).toMatchObject({ result: { total: 2, offset: 0, nextOffset: 1 } });
    expect(results[2]).toMatchObject({ result: { components: { unread: true } } });
    expect(results[3]).toMatchObject({
      result: {
        coverage: 'partial',
        partial: true,
        complete: false,
        gaps: [
          { startLine: 3, endLine: 4 },
          { startLine: 7, endLine: 7 },
        ],
      },
    });
    expect(results[4]).toMatchObject({
      result: { total: 3, offset: 20, nextOffset: null, complete: false, entries: [] },
    });
  });

  it('keeps complete long text and does not auto-follow its chunks', () => {
    const { directory } = fixture();
    const { results } = batchApi.readEvidenceBatch(directory, {
      operations: [
        { id: 'all', op: 'exact', pointer: '/text' },
        { id: 'page', op: 'list', pointer: '/text', limit: 1 },
      ],
    });
    expect(results[0]).toMatchObject({ result: 'x'.repeat(20000) });
    expect(results[1]).toMatchObject({ result: { kind: 'text', total: 3, nextOffset: 1, complete: false } });
  });

  it('attributes missing and wrong identities without discarding successful siblings', () => {
    const { directory } = fixture();
    const requests = [
      { id: 'first', op: 'exact', pointer: '/items/0' },
      { id: 'missing', op: 'exact', pointer: '/components/foreign' },
      { id: 'wrong-input', op: 'candidates', pointer: '/components/0', name: 'foreign' },
      { id: 'last', op: 'exact', pointer: '/items/2' },
    ];
    expect(batchApi.readEvidenceBatch(directory, { operations: requests }).results).toMatchObject([
      { id: 'first', op: 'exact', ok: true, result: 1 },
      {
        id: 'missing',
        op: 'exact',
        ok: false,
        error: { code: 'EVIDENCE_READ_FAILED', message: 'Evidence key not found: foreign' },
      },
      {
        id: 'wrong-input',
        op: 'candidates',
        ok: false,
        error: { code: 'EVIDENCE_READ_FAILED', message: 'Expected one exact source input' },
      },
      { id: 'last', op: 'exact', ok: true, result: 3 },
    ]);
  });

  it('cannot reveal candidate-free records by pointer, guessed aware-view record ID or alternate operation', () => {
    const aware = fixture();
    const withheld = fixture(true);
    const reader = new readerModule.IndexedEvidenceReader(aware.directory);
    let candidateId: string;
    try {
      candidateId = (reader.read('/components/0/sourceCandidates', 0) as { evidenceId: string }).evidenceId;
    } finally {
      reader.close();
    }
    const requests = [
      { id: 'component', op: 'component', pointer: '/components/0' },
      { id: 'guess', op: 'exact', pointer: candidateId },
      { id: 'exact', op: 'exact', pointer: '/components/0/sourceCandidates' },
      { id: 'list', op: 'list', pointer: '/components/0/sourceCandidates' },
      { id: 'inputs', op: 'inputs', pointer: '/components/0' },
      { id: 'candidates', op: 'candidates', pointer: '/components/0', name: 'label' },
    ];
    const { results } = batchApi.readEvidenceBatch(withheld.directory, { operations: requests });
    expect(results[0]).toMatchObject({ ok: true, result: { sourceInputs: { status: 'withheld-or-unavailable' } } });
    expect(results.slice(1).every((result) => !result.ok)).toBe(true);
    expect(JSON.stringify(results)).not.toContain('node:label');
  });

  it('detects changed records independently and closes the shared reader', () => {
    const { directory } = fixture();
    const index = new DatabaseSync(join(directory, 'record-index.sqlite'), { readOnly: true });
    let location: { offset: number; bytes: number };
    try {
      location = index.prepare("SELECT offset, bytes FROM records WHERE kind = 'text' LIMIT 1").get() as unknown as {
        offset: number;
        bytes: number;
      };
    } finally {
      index.close();
    }
    const records = readFileSync(join(directory, 'records.jsonl'));
    records[location.offset + location.bytes - 3] = 'y'.charCodeAt(0);
    chmodSync(join(directory, 'records.jsonl'), 0o600);
    writeFileSync(join(directory, 'records.jsonl'), records);
    vi.mocked(closeSync).mockClear();
    const { results } = batchApi.readEvidenceBatch(directory, {
      operations: [
        { id: 'bad', op: 'exact', pointer: '/text' },
        { id: 'good', op: 'exact', pointer: '/items' },
      ],
    });
    expect(results[0]).toMatchObject({ ok: false, error: { message: 'Changed evidence record' } });
    expect(results[1]).toMatchObject({ ok: true, result: [1, 2, 3] });
    expect(closeSync).toHaveBeenCalledTimes(1);
  });

  it('opens and closes one records file and reads one manifest for the whole batch', () => {
    const { directory } = fixture();
    vi.mocked(openSync).mockClear();
    vi.mocked(closeSync).mockClear();
    vi.mocked(readFileSync).mockClear();
    batchApi.readEvidenceBatch(directory, { operations });
    expect(openSync).toHaveBeenCalledTimes(1);
    expect(closeSync).toHaveBeenCalledTimes(1);
    expect(readFileSync).toHaveBeenCalledTimes(1);
  });

  it('accepts an empty batch and boundary integer values', () => {
    const { directory } = fixture();
    expect(batchApi.readEvidenceBatch(directory, { operations: [] })).toEqual({ results: [] });
    expect(
      batchApi
        .readEvidenceBatch(directory, {
          operations: [
            { id: 'depth', op: 'read', pointer: '/items/0', depth: Number.MAX_SAFE_INTEGER },
            { id: 'offset', op: 'list', pointer: '/items', offset: Number.MAX_SAFE_INTEGER, limit: 1 },
            { id: 'limit', op: 'inputs', pointer: '/components/0', limit: Number.MAX_SAFE_INTEGER },
            { id: 'range', op: 'source', pointer: '/sourceInput/files/0', start: 1, end: Number.MAX_SAFE_INTEGER },
          ],
        })
        .results.every((result) => result.ok),
    ).toBe(true);
  });

  it('rejects sparse structured operation arrays rather than silently dropping a member', () => {
    const { directory } = fixture();
    vi.mocked(openSync).mockClear();
    expect(() => batchApi.readEvidenceBatch(directory, { operations: new Array(1) })).toThrow(
      'Expected request object',
    );
    expect(openSync).not.toHaveBeenCalled();
  });

  it.each(
    [
      null,
      [],
      {},
      { operations: {} },
      { operations: [], extra: true },
      { operations: [{ id: 'x', op: 'unknown', pointer: '' }] },
      { operations: [{ id: 'x', op: 'exact', pointer: '', depth: 1 }] },
      { operations: [{ id: 'x', op: 'read', pointer: '', name: 'extra' }] },
      { operations: [{ id: '', op: 'exact', pointer: '' }] },
      { operations: [{ op: 'exact', pointer: '' }] },
      { operations: [{ id: 'x', op: 'exact', pointer: 1 }] },
      { operations: [{ id: 'x', op: 'exact' }] },
      { operations: [{ id: 'x', op: 'candidates', pointer: '', name: '' }] },
      {
        operations: [
          { id: 'x', op: 'exact', pointer: '' },
          { id: 'x', op: 'read', pointer: '' },
        ],
      },
    ].map((envelope) => ({ envelope })),
  )('rejects malformed envelopes before opening any reader: %j', ({ envelope }) => {
    const { directory } = fixture();
    vi.mocked(openSync).mockClear();
    expect(() => batchApi.readEvidenceBatch(directory, envelope)).toThrow(/Expected|Unknown|Unexpected|Duplicate/);
    expect(openSync).not.toHaveBeenCalled();
  });

  it.each([
    { op: 'read', depth: -1 },
    { op: 'read', depth: 0.5 },
    { op: 'read', depth: '1' },
    { op: 'read', depth: Infinity },
    { op: 'read', depth: Number.MAX_SAFE_INTEGER + 1 },
    { op: 'list', offset: -1 },
    { op: 'inputs', offset: 1.5 },
    { op: 'list', limit: 0 },
    { op: 'inputs', limit: '20' },
    { op: 'source', start: 0, end: 1 },
    { op: 'source', start: 2, end: 1 },
    { op: 'source', start: 1 },
    { op: 'source', start: 1, end: NaN },
  ])('rejects noncanonical structured numeric arguments before any dispatch: %j', (arguments_) => {
    const { directory } = fixture();
    vi.mocked(openSync).mockClear();
    expect(() =>
      batchApi.readEvidenceBatch(directory, {
        operations: [
          { id: 'valid', op: 'exact', pointer: '/items' },
          { id: 'invalid', pointer: '/items', ...arguments_ },
        ],
      }),
    ).toThrow(/Expected|Page size/);
    expect(openSync).not.toHaveBeenCalled();
  });

  it('rejects a batch beyond the explicit operation count bound without dropping members', () => {
    const { directory } = fixture();
    expect(() =>
      batchApi.readEvidenceBatch(directory, {
        operations: Array.from({ length: 101 }, (_, index) => ({
          id: String(index),
          op: 'exact',
          pointer: '/items/0',
        })),
      }),
    ).toThrow('100');
    expect(
      batchApi.readEvidenceBatch(directory, {
        operations: Array.from({ length: 100 }, (_, index) => ({
          id: String(index),
          op: 'exact',
          pointer: '/items/0',
        })),
      }).results,
    ).toHaveLength(100);
  });

  it('does not reuse parsed records across batches or evidence directories', () => {
    const { directory } = fixture();
    const request = { operations: [{ id: 'x', op: 'exact', pointer: '/text' }] };
    expect(batchApi.readEvidenceBatch(directory, request).results[0]).toMatchObject({ ok: true });
    const recordsPath = join(directory, 'records.jsonl');
    const contents = readFileSync(recordsPath, 'utf8').replace('xxxxxxxx', 'yyyyyyyy');
    chmodSync(recordsPath, 0o600);
    writeFileSync(recordsPath, contents);
    expect(batchApi.readEvidenceBatch(directory, request).results[0]).toMatchObject({ ok: false });
    expect(batchApi.readEvidenceBatch(fixture().directory, request).results[0]).toMatchObject({ ok: true });
  });
});

describe('reader command boundary', () => {
  it('prints one usage line per table operation and the quoted stdin batch form', () => {
    const { directory } = fixture();
    const { usage } = batchApi.runEvidenceReader([directory, 'help']) as { usage: string[] };
    const command = `'${process.execPath}' '${process.argv[1]}' '${directory}'`;
    expect(usage.slice(0, -3).map((line) => line.slice(command.length + 1).split(/[ :]/)[0])).toEqual(
      Object.keys(EVIDENCE_OPERATIONS),
    );
    expect(usage.at(-2)).toBe(`printf '%s\\n' '<json>' | ${command} batch`);
    expect(usage.at(-1)).toContain('\\u0027');
    expect(shellArgument("it's")).toBe(`'it'"'"'s'`);
    expect(() => batchApi.runEvidenceReader([directory, 'help', 'extra'])).toThrow('Unexpected trailing');
  });

  it('reads exactly one stdin envelope through the batch command', () => {
    const { directory } = fixture();
    const stdin = vi.fn(() => JSON.stringify({ operations }));
    expect(batchApi.runEvidenceReader([directory, 'batch'], stdin)).toEqual(
      batchApi.readEvidenceBatch(directory, { operations }),
    );
    expect(stdin).toHaveBeenCalledTimes(1);
  });

  it.each(['', '{', '{"operations":[]} {"operations":[]}', '{"operations":[]} trailing'])(
    'rejects malformed or trailing stdin JSON: %s',
    (input) => {
      const { directory } = fixture();
      vi.mocked(openSync).mockClear();
      expect(() => batchApi.runEvidenceReader([directory, 'batch'], () => input)).toThrow(/JSON|Unexpected/);
      expect(openSync).not.toHaveBeenCalled();
    },
  );

  it.each(
    [
      ['batch', 'extra'],
      ['exact', '', 'extra'],
      ['read', '', '1', 'extra'],
      ['list', '', '0', '1', 'extra'],
      ['source', '', '1', '2', 'extra'],
      ['inputs', '', '0', '1', 'extra'],
      ['candidates', '', 'label', 'extra'],
      ['component', '', 'extra'],
      ['unknown'],
    ].map((arguments_) => ({ arguments_ })),
  )('rejects unknown and excess positional operations before opening evidence: %j', ({ arguments_ }) => {
    const { directory } = fixture();
    vi.mocked(openSync).mockClear();
    expect(() => batchApi.runEvidenceReader([directory, ...arguments_])).toThrow(/Expected|Unknown|Unexpected/);
    expect(openSync).not.toHaveBeenCalled();
  });

  it('retains positional defaults, exact unbounded reads and legacy numeric spellings', () => {
    const { directory } = fixture();
    expect(batchApi.runEvidenceReader([directory, 'read', '/items', '0'])).toMatchObject({ unread: true });
    expect(batchApi.runEvidenceReader([directory, 'exact', '/text'])).toBe('x'.repeat(20000));
    expect(batchApi.runEvidenceReader([directory, 'list', '/items', '0', '1e1'])).toMatchObject({ complete: true });
    expect(batchApi.runEvidenceReader([directory, 'source', '/sourceInput/files/0', '1', '7'])).toMatchObject({
      complete: false,
    });
  });

  it('closes the reader when a single operation throws', () => {
    const { directory } = fixture();
    vi.mocked(closeSync).mockClear();
    expect(() => batchApi.runEvidenceReader([directory, 'exact', '/foreign'])).toThrow('Evidence key not found');
    expect(closeSync).toHaveBeenCalledTimes(1);
  });

  it('keeps record lookup hash identities exact', () => {
    const { directory } = fixture();
    const id = createHash('sha256')
      .update(JSON.stringify({ kind: 'array', entries: [1, 2, 3] }))
      .digest('hex');
    expect(batchApi.runEvidenceReader([directory, 'exact', `@${id}`])).toEqual([1, 2, 3]);
  });
});

describe('reader operation identity', () => {
  const capture = (action: () => unknown) => {
    try {
      return { ok: action() };
    } catch (error) {
      return { error: (error as Error).message };
    }
  };
  const argv = [
    ['component', '/components/0'],
    ['component'],
    ['read', '/components/0'],
    ['read', '/components/0', '2'],
    ['read', '', 'x'],
    ['exact', '/items'],
    ['list', '/items'],
    ['list', '/items', '1', '1'],
    ['list', '/items', '0', '0'],
    ['catalog', '/components', '0', '1'],
    ['inputs', '/components/0', '1'],
    ['source', '/sourceInput/files/0', '1', '7'],
    ['source', '/sourceInput/files/0', '2'],
    ['source', '/sourceInput/files/0', '3', '1'],
    ['candidates', '/components/0', 'label'],
    ['candidates', '/components/0'],
    ['unknown', '', '1', '2'],
    ['unknown', '', '1', '2', '3'],
    ['component', '', 'extra'],
  ];
  const requests = [
    { op: 'component', pointer: '/components/0' },
    { op: 'read', pointer: '/components/0' },
    { op: 'read', pointer: '/components/0', depth: 2 },
    { op: 'exact', pointer: '/components/0/sourceCandidates/0' },
    { op: 'list', pointer: '/text', offset: 1 },
    { op: 'catalog', pointer: '/components' },
    { op: 'inputs', pointer: '/components/0', limit: 1 },
    { op: 'source', pointer: '/sourceInput/files/0', start: 1, end: 7, offset: 3 },
    { op: 'source', pointer: '/sourceInput/files/0', start: 0, end: 7 },
    { op: 'source', pointer: '/sourceInput/files/0', start: 1 },
    { op: 'candidates', pointer: '/components/0', name: 'count' },
    { op: 'candidates', pointer: '/components/0', name: 1 },
    { op: 'list', pointer: '', limit: 0, extra: 1 },
    { op: 'list', extra: 1 },
    { op: 'unknown' },
    { op: 'unknown', pointer: '' },
    { op: 'read', pointer: '', depth: -1 },
    { op: 'inputs', pointer: '', offset: 0.5 },
    null,
  ];
  it('keeps argv, single and batch outputs and errors unchanged', () => {
    const { directory } = fixture();
    expect({
      argv: argv.map((args) => capture(() => batchApi.runEvidenceReader([directory, ...args]))),
      single: requests.map((request) =>
        capture(() =>
          batchApi.runEvidenceReader([directory, 'batch'], () =>
            JSON.stringify({ operations: [{ id: 'x', ...(request ?? {}) }] }),
          ),
        ),
      ),
      batch: capture(() =>
        batchApi.readEvidenceBatch(directory, {
          operations: requests
            .slice(0, 8)
            .concat(requests.slice(10, 11))
            .map((request, index) => ({ id: String(index), ...request })),
        }),
      ),
    }).toMatchSnapshot();
  });
});
