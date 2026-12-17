import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createGenerationHashBindings,
  type GenerationHashBindings,
} from '../../src/source-evidence/generation-captured-source/hash-lookup.js';
import type { CapturedFileHandle } from '../../src/persistence/src/session/repositories/source-evidence-store/types.js';
import {
  bindSourceCandidatesToCapture,
  bindSourceCandidatesWithBindings,
  bindSourceClosureToCapture,
  bindCompilerReadsToCapture,
} from '../../src/steps/extraction/src/candidates/bind-source-candidates.js';
import type { SourceFactLocation, ExtractionDiagnostics } from '../../src/steps/extraction/src/candidates/types.js';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';
import type { SourceClosureEvidence } from '../../src/steps/extraction/source-closure/source-evidence.js';

const bindings: GenerationHashBindings[] = [],
  directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  bindings.splice(0).forEach((value) => value.close());
  directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true }));
});
function root() {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), 'generation-hash-controls-')));
  directories.push(path);
  return path;
}
function authority(paths: Array<{ canonicalPath: string; textHash: string | null }>) {
  const files: CapturedFileHandle[] = paths.map((value, ordinal) => ({
    ...value,
    ordinal,
    recordId: `record-${ordinal}`,
    fileId: `file-${ordinal}`,
    displayPath: `example-${ordinal}.ts`,
    kind: ordinal % 3 === 0 ? 'full' : ordinal % 3 === 1 ? 'excerpts' : 'unavailable',
  }));
  return {
    handle: {
      envelopeId: 'example',
      digest: 'a'.repeat(64),
      extractionStepId: 1,
      coverage: 'partial' as const,
      readiness: 'ready' as const,
      sessionId: 'example',
      storageVersion: 1 as const,
      storeId: 'store',
      rootRecordId: 'root',
    },
    assertCurrent: vi.fn(),
    pageFiles: vi.fn((offset = 0, limit = 20) => ({
      entries: files.slice(offset, offset + limit),
      offset,
      total: files.length,
      nextOffset: offset + limit < files.length ? offset + limit : null,
    })),
  };
}
function open(source: ReturnType<typeof authority>, options: Parameters<typeof createGenerationHashBindings>[1] = {}) {
  const value = createGenerationHashBindings(source, options);
  bindings.push(value);
  return value;
}
function location(canonicalPath: string, textHash: string | null): SourceFactLocation {
  return {
    fileId: null,
    canonicalPath,
    textHash,
    startLine: 1,
    endLine: 100,
    startOffset: null,
    endOffset: null,
    binding: 'unverified',
  };
}
function closure(loc: SourceFactLocation): SourceClosureEvidence {
  return {
    schemaVersion: 1,
    semantics: 'lexical-source',
    captureBinding: null,
    rootId: 'root',
    status: 'available',
    reason: null,
    coverage: 'complete-within-declared-bound',
    binding: 'unverified',
    nodes: [{ id: 'root', location: loc, observationIds: [], edges: [], ends: [] }],
    groups: [],
    summaries: [],
    reads: [],
    omissions: [{ reason: 'example', location: loc, count: 1 }],
    maxIterations: 64,
  };
}
function component(loc: SourceFactLocation): RawComponentDefinition {
  return {
    name: 'Example',
    source: loc.canonicalPath!,
    framework: 'react',
    props: [],
    slots: [],
    componentFacts: {
      schemaVersion: 1,
      members: [{ name: 'Member', certainty: 'certain', location: loc }],
      sourceClosure: closure(loc),
    },
  };
}

it('preserves canonical-last keys and distinct first/last normalized fallback with null presence', () => {
  const directory = root(),
    target = join(directory, 'target.ts'),
    alias = join(directory, 'alias.ts');
  writeFileSync(target, 'example');
  symlinkSync(target, alias);
  const source = authority([
    { canonicalPath: alias, textHash: 'first' },
    { canonicalPath: alias, textHash: 'last' },
  ]);
  const disk = open(source);
  expect(disk.candidate.captured.get(target)).toBe('last');
  expect(disk.closure.captured.get(target)).toBe('last');
  expect(disk.candidate.captured.get(alias)).toBe('last');
  expect(disk.closure.captured.get(alias)).toBe('first');
  expect(disk.compiler.captured.get(alias)).toBeUndefined();
  const nullable = open(
    authority([
      { canonicalPath: alias, textHash: 'first' },
      { canonicalPath: alias, textHash: null },
    ]),
  );
  expect(nullable.candidate.captured.get(target)).toBeNull();
  expect(nullable.closure.captured.get(target)).toBeNull();
  expect(nullable.compiler.captured.get(target)).toBeNull();
});

it.each(['exact', 'changed', null])(
  'retains complete original candidate/closure/compiler outputs for location hash %s',
  (hash) => {
    const files = [
      { canonicalPath: '/example/component.ts', textHash: 'exact' },
      { canonicalPath: '/example/component.ts', textHash: null },
      { canonicalPath: '/example/component.ts', textHash: 'exact' },
    ];
    const source = authority(files),
      disk = open(source),
      loc = location(files[0]!.canonicalPath, hash),
      inputs = [component(loc)];
    expect(bindSourceCandidatesWithBindings(inputs, disk)).toEqual(bindSourceCandidatesToCapture(inputs, files));
    expect(bindSourceClosureToCapture(closure(loc), [], null, disk.closure)).toEqual(
      bindSourceClosureToCapture(closure(loc), files),
    );
    const diagnostics: ExtractionDiagnostics = {
      schemaVersion: 1,
      projects: [],
      modules: [],
      references: [],
      used: {},
      coverage: 'partial',
      limits: {},
      reads: [
        { path: loc.canonicalPath!, kind: 'compiler', outcome: 'read', textHash: hash, byteLength: 4, reason: null },
      ],
    };
    expect(bindCompilerReadsToCapture(diagnostics, [], disk.compiler)).toEqual(
      bindCompilerReadsToCapture(diagnostics, files),
    );
    expect(inputs[0]!.componentFacts!.members![0]!.location?.binding).toBe('unverified');
  },
);

it.each([130, 1300])(
  'consumes all %i authenticated metadata entries in bounded pages without a disk cache',
  (count) => {
    const source = authority(
      Array.from({ length: count }, (_, index) => ({
        canonicalPath: `/example/file-${index}.ts`,
        textHash: String(index),
      })),
    );
    const disk = open(source);
    expect(disk.fileCount).toBe(count);
    expect(disk.candidate.captured.get(`/example/file-${count - 1}.ts`)).toBe(String(count - 1));
    expect(source.pageFiles.mock.calls.every((call) => call[1] === 20)).toBe(true);
    expect(source.pageFiles.mock.calls).toHaveLength(Math.ceil(count / 20));
    disk.close();
    disk.close();
    expect(() => disk.candidate.captured.get('/example/file-0.ts')).toThrow(/closed/i);
  },
);

it('rejects incomplete metadata inventory or changed authority and cleans construction failures', () => {
  const source = authority([{ canonicalPath: '/example/component.ts', textHash: 'exact' }]);
  source.pageFiles.mockImplementation(() => ({ entries: [], offset: 0, total: 1, nextOffset: null }));
  expect(() => createGenerationHashBindings(source)).toThrow(/incomplete/i);
  const valid = authority([{ canonicalPath: '/example/component.ts', textHash: 'exact' }]),
    disk = open(valid);
  valid.handle.rootRecordId = 'changed';
  expect(() => disk.candidate.captured.get('/example/component.ts')).toThrow(/identity/i);
});

it('joins operation cancellation before returning a cached canonical resolution', () => {
  const source = authority([{ canonicalPath: '/example/component.ts', textHash: 'exact' }]),
    controller = new AbortController();
  const disk = open(source, { signal: controller.signal });
  source.assertCurrent.mockImplementationOnce(() => controller.abort(new Error('Synthetic cancellation during read')));
  expect(() => disk.candidate.canonicalPath('/example/component.ts')).toThrow(/cancellation/i);
});

it('preserves complete Unicode metadata keys and refuses stale authoritative source before lookup', () => {
  const path = '/example/alias\0\ud800.ts',
    source = authority([{ canonicalPath: path, textHash: null }]),
    disk = open(source);
  expect(disk.candidate.canonicalPath(path)).toBe(path);
  expect(disk.candidate.captured.get(path)).toBeNull();
  expect(disk.candidate.captured.get('/example/alias\0\ud801.ts')).toBeUndefined();
  source.assertCurrent.mockImplementation(() => {
    throw new Error('Stale captured source authority');
  });
  expect(() => disk.closure.captured.get(path)).toThrow(/stale/i);
  expect(() => disk.compiler.canonicalPath(path)).toThrow(/stale/i);
});

it('refreshes symlink resolutions between operations while preserving each existing operation cache', () => {
  const directory = root(),
    first = join(directory, 'first.ts'),
    second = join(directory, 'second.ts'),
    alias = join(directory, 'alias.ts');
  writeFileSync(first, 'first');
  writeFileSync(second, 'second');
  symlinkSync(first, alias);
  const files = [{ canonicalPath: first, textHash: 'exact' }],
    source = authority(files),
    disk = open(source),
    input = [component(location(alias, 'exact'))];
  const expected = bindSourceCandidatesToCapture(input, files);
  expect(bindSourceCandidatesWithBindings(input, disk)).toEqual(expected);
  unlinkSync(alias);
  symlinkSync(second, alias);
  expect(bindSourceCandidatesWithBindings(input, disk)).toEqual(expected);
  expect(bindSourceCandidatesWithBindings(input, open(source))).toEqual(bindSourceCandidatesToCapture(input, files));
});

it('checks authority once around a current binding pass and again after it', () => {
  const source = authority([{ canonicalPath: '/example/component.ts', textHash: 'exact' }]),
    disk = open(source);
  source.assertCurrent.mockClear();
  const hashes = disk.withinCurrent(() =>
    Array.from({ length: 50 }, () =>
      disk.candidate.captured.get(disk.candidate.canonicalPath('/example/component.ts')),
    ),
  );
  expect(hashes.every((hash) => hash === 'exact')).toBe(true);
  expect(source.assertCurrent).toHaveBeenCalledTimes(2);
  expect(() =>
    disk.withinCurrent(() => {
      source.assertCurrent.mockImplementation(() => {
        throw new Error('Stale captured source authority');
      });
    }),
  ).toThrow(/stale/i);
  expect(() => disk.candidate.captured.get('/example/component.ts')).toThrow(/stale/i);
});
