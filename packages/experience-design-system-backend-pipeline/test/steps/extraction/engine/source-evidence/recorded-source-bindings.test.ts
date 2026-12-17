import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readdirSync,
  symlinkSync,
  unlinkSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { createRecordedExtractionBindings } from '../../../../../src/steps/extraction/source-evidence/recorded-capture-bindings.js';
import { captureSourceEvidenceRecords } from '../../../../../src/steps/extraction/source-evidence/capture-records.js';
import { captureSourceEvidence } from '../../../../../src/steps/extraction/source-evidence/capture.js';
import { beginCapturedSource } from '../../../../../src/persistence/src/session/repositories/source-evidence-store/index.js';
import {
  openPipelineDb,
  getOrCreateSession,
  createStep,
} from '../../../../../src/persistence/src/session/repositories/db.js';
import { createCapturedLocationBinder } from '../../../../../src/persistence/src/session/repositories/captured-file-lookup.js';
import { bindSavedSourceReferences } from '../../../../../src/persistence/src/session/repositories/source-reference-binding.js';
import { ImportMemoryCapacityError } from '../../../../../src/memory/evidence-memory-errors.js';
import {
  bindSourceCandidatesToCapture,
  bindSourceCandidatesWithBindings,
  bindSourceClosureToCapture,
  bindCompilerReadsToCapture,
} from '../../../../../src/steps/extraction/src/candidates/bind-source-candidates.js';
import type { SourceFactLocation } from '../../../../../src/steps/extraction/src/candidates/types.js';
import type {
  SourceReferenceIndex,
  SourceCallerValue,
} from '../../../../../src/steps/extraction/src/types/source-references.js';
import type { SourceClosureEvidence } from '../../../../../src/steps/extraction/source-closure/source-evidence.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
async function setup(text = '𝒜\r\nβ\n', signal?: AbortSignal) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'recorded-bindings-')));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, 'example');
  mkdirSync(root);
  const path = join(root, 'View.md');
  writeFileSync(path, text);
  const db: DatabaseSync = openPipelineDb(join(directory, 'fixture.sqlite'));
  cleanups.push(() => db.close());
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const stepId = createStep(db, sessionId, 'analyze extract', {});
  const writer = beginCapturedSource(db, { sessionId, extractionStepId: stepId, signal });
  cleanups.push(() => writer.abort());
  const duplicateAlias = join(root, 'duplicate.md');
  symlinkSync(path, duplicateAlias);
  const request = { projectRoot: root, filePaths: [path, duplicateAlias, path, join(root, 'Missing.md')], signal };
  const native = await captureSourceEvidence(request);
  const recorded = await captureSourceEvidenceRecords(writer, { ...request, inventory: native.inventory });
  const storageDirectory = join(directory, 'bindings');
  mkdirSync(storageDirectory);
  return { directory, root, path, text, writer, recorded, native, db, stepId, storageDirectory, request, sessionId };
}
function open(context: Awaited<ReturnType<typeof setup>>, options = {}) {
  const bindings = createRecordedExtractionBindings(context.recorded, {
    storageDirectory: context.storageDirectory,
    ...options,
  });
  cleanups.push(() => bindings.close());
  return bindings;
}
function location(context: Awaited<ReturnType<typeof setup>>, offset = 0): SourceFactLocation {
  const file = context.native.files.find((file) => file.canonicalPath === context.path)!;
  const line = context.text.slice(0, offset).split('\n').length;
  return {
    fileId: null,
    canonicalPath: context.path,
    textHash: file.textHash,
    startLine: line,
    endLine: line,
    startOffset: offset,
    endOffset: offset,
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

it('binds the complete original native candidate, fact, closure and compiler policies before publication', async () => {
  const context = await setup(),
    bindings = open(context),
    loc = location(context);
  const components = [
    {
      name: 'View',
      source: context.path,
      framework: 'react' as const,
      props: [],
      slots: [],
      componentFacts: {
        schemaVersion: 1 as const,
        members: [{ name: 'Member', certainty: 'certain' as const, location: loc }],
        sourceClosure: closure(loc),
      },
    },
  ];
  expect(bindings.fileCount).toBe(context.native.files.length);
  expect(bindSourceCandidatesWithBindings(components, bindings)).toEqual(
    bindSourceCandidatesToCapture(components, context.native.files),
  );
  expect(bindSourceClosureToCapture(closure(loc), [], null, bindings.closure)).toEqual(
    bindSourceClosureToCapture(closure(loc), context.native.files),
  );
  const diagnostics = {
    schemaVersion: 1 as const,
    projects: [],
    modules: [],
    references: [],
    used: {},
    coverage: 'partial' as const,
    limits: {},
    reads: [
      {
        path: context.path,
        kind: 'compiler' as const,
        outcome: 'read' as const,
        textHash: loc.textHash,
        byteLength: 8,
        reason: null,
      },
    ],
  };
  expect(bindCompilerReadsToCapture(diagnostics, [], bindings.compiler)).toEqual(
    bindCompilerReadsToCapture(diagnostics, context.native.files),
  );
  expect(context.db.prepare('SELECT count(*) AS n FROM session_source_envelopes').get()!.n).toBe(0);
  expect(context.db.prepare('SELECT status FROM steps WHERE id=?').get(context.stepId)!.status).toBe('pending');
  expect(bindings).not.toHaveProperty('handle');
  expect(bindings).not.toHaveProperty('readiness');
});

it('retains exact native strict ranges and reference downgrades at every UTF16 boundary', async () => {
  const context = await setup('𝒜\r\nβ\n' + 'x'.repeat(8190) + '😀\n'),
    bindings = open(context);
  const nativeBind = createCapturedLocationBinder(context.native.files);
  for (const offset of [0, 1, 2, 3, 4, 5, 6, 8195, 8196, 8197, context.text.length]) {
    const loc = location(context, offset);
    for (const change of [
      {},
      { textHash: 'changed' },
      { textHash: null },
      { startLine: 999 },
      { endOffset: context.text.length + 1 },
      { startOffset: -1 },
      { canonicalPath: null },
      { startOffset: 0.5, endOffset: 0.5 },
    ]) {
      const input = { ...loc, ...change };
      expect(bindings.bindLocation(input)).toEqual(nativeBind(input));
    }
  }
  const loc = location(context);
  const caller: SourceCallerValue = {
    name: 'label',
    parameterIndex: 0,
    state: 'provided',
    origin: 'fixed',
    representation: 'literal',
    expression: 'example',
    value: 'example',
    location: loc,
    valueLocation: loc,
    components: [{ declarationId: 'child', location: loc }],
    reasons: [],
    parts: [],
  };
  const index: SourceReferenceIndex = {
    schemaVersion: 1,
    semantics: 'lexical-reference-observations',
    componentDeclarationId: 'declaration',
    declaration: { ...location(context), startLine: 99 },
    files: [{ location: loc, selected: true, roles: ['evidence'] }],
    references: [
      {
        id: 'reference',
        kind: 'call',
        location: loc,
        expression: 'View()',
        owner: loc,
        ancestors: [loc],
        conditions: [],
        targets: [{ declarationId: 'target', location: loc, conditions: [] }],
        inputs: [{ ...caller, parts: [caller] }],
        history: [caller],
        arguments: [caller],
        reasons: [],
      },
    ],
    summaries: [
      {
        inputName: 'label',
        inputDeclaration: loc,
        constraint: { kind: 'finite', alternatives: ['example'], typeText: 'string' },
        counts: { provided: 1, omitted: 0, unknown: 0, fixed: 1, forwarded: 0 },
        samples: [{ value: 'example', location: loc, referenceId: 'reference', violation: false }],
        components: [{ declarationId: 'child', location: loc, count: 1 }],
        reasons: [],
      },
    ],
    omissions: [{ reason: 'example', location: loc, count: 1 }],
    coverage: 'partial',
    limits: { maxNodes: 100, maxReferences: 100, maxFiles: 100, maxDepth: 10 },
    used: { nodes: 1, references: 0, files: 0, depth: 0 },
  };
  expect(bindSavedSourceReferences(index, bindings.bindLocation)).toEqual(
    bindSavedSourceReferences(index, context.native.files),
  );
});

it('preserves original operation path caching and captured bytes after live source mutation', async () => {
  const context = await setup(),
    bindings = open(context),
    alias = join(context.root, 'alias.md');
  symlinkSync(context.path, alias);
  const loc = { ...location(context), canonicalPath: alias };
  const nativeBind = createCapturedLocationBinder(context.native.files);
  const expected = nativeBind(loc);
  expect(bindings.bindLocation(loc)).toEqual(expected);
  writeFileSync(context.path, 'changed source');
  const replacement = join(context.root, 'replacement.md');
  writeFileSync(replacement, 'replacement source');
  unlinkSync(alias);
  symlinkSync(replacement, alias);
  expect(nativeBind(loc)).toEqual(expected);
  expect(bindings.bindLocation(loc)).toEqual(expected);
});

it.each(['abort', 'seal', 'close', 'cancel'] as const)(
  'refuses producer callbacks after %s and removes its private index',
  async (phase) => {
    const controller = new AbortController(),
      context = await setup(undefined, controller.signal),
      bindings = open(context);
    if (phase === 'abort') context.writer.abort();
    if (phase === 'close') bindings.close();
    if (phase === 'cancel') controller.abort(new Error('Example cancellation'));
    if (phase === 'seal')
      context.writer.finalize({
        capture: context.recorded.capture,
        observations: context.writer.object([
          { key: 'accepted', value: context.writer.array([]) },
          { key: 'rejected', value: context.writer.array([]) },
        ]),
        extractionByteBinding: context.recorded.extractionByteBinding,
      });
    expect(() => bindings.candidate.captured.get(context.path)).toThrow();
    expect(() => bindings.compiler.canonicalPath(context.path)).toThrow();
    expect(() => bindings.bindLocation(location(context))).toThrow();
    if (phase !== 'close')
      expect(() =>
        createRecordedExtractionBindings(context.recorded, { storageDirectory: context.storageDirectory }),
      ).toThrow();
    bindings.close();
    bindings.close();
    expect(readdirSync(context.storageDirectory)).toEqual([]);
  },
);

it('refuses foreign clones, evidence swaps and method replacements before creating any cache', async () => {
  const context = await setup(),
    foreign = await setup();
  expect(() =>
    createRecordedExtractionBindings({ ...context.recorded }, { storageDirectory: context.storageDirectory }),
  ).toThrow(/foreign|issued/i);
  const evidence = context.recorded.evidence;
  Object.assign(context.recorded, { evidence: foreign.recorded.evidence });
  expect(() =>
    createRecordedExtractionBindings(context.recorded, { storageDirectory: context.storageDirectory }),
  ).toThrow(/changed|identity/i);
  Object.assign(context.recorded, { evidence });
  const files = evidence.files;
  evidence.files = foreign.recorded.evidence.files;
  expect(() =>
    createRecordedExtractionBindings(context.recorded, { storageDirectory: context.storageDirectory }),
  ).toThrow(/changed|identity/i);
  evidence.files = files;
  Object.assign(context.recorded, { digest: 'changed' });
  expect(() =>
    createRecordedExtractionBindings(context.recorded, { storageDirectory: context.storageDirectory }),
  ).toThrow(/changed|identity/i);
  expect(readdirSync(context.storageDirectory)).toEqual([]);
});

it('refuses an indivisible full file above admission and releases text after mapping failure', async () => {
  const context = await setup('x'.repeat(4000)),
    bindings = open(context, { maximumFileBytes: 1024 });
  expect(() => bindings.bindLocation(location(context))).toThrow(ImportMemoryCapacityError);
  bindings.close();
  const admitted = open(context),
    failure = location(context);
  Object.defineProperty(failure, 'startOffset', {
    get() {
      throw new Error('Example callback failure');
    },
  });
  expect(() => admitted.bindLocation(failure)).toThrow(/callback failure/i);
  const file = context.recorded.evidence.firstFileByCanonicalPath(context.path)!;
  if (file.captured.kind !== 'full') throw new Error('Missing full text');
  const lease = context.recorded.evidence.openText(file.captured.text);
  expect(lease.readAll(8192)).toBe(context.text);
  lease.close();
  expect(admitted.bindLocation(location(context)).binding).toBe('verified');
});

it('keeps strict observed-path caching separate from hash construction resolutions', async () => {
  const context = await setup(),
    bindings = open(context);
  const replacement = join(context.root, 'replacement.md');
  writeFileSync(replacement, context.text);
  unlinkSync(context.path);
  symlinkSync(replacement, context.path);
  const loc = location(context);
  const nativeBind = createCapturedLocationBinder(context.native.files);
  expect(nativeBind(loc).binding).toBe('unavailable');
  expect(bindings.bindLocation(loc)).toEqual(nativeBind(loc));
});

it('refuses an older producer after the same writer issues a replacement capture', async () => {
  const context = await setup(),
    old = open(context);
  const replacement = await captureSourceEvidenceRecords(context.writer, {
    ...context.request,
    inventory: context.native.inventory,
  });
  expect(() => old.candidate.captured.get(context.path)).toThrow(/stale|replaced/i);
  expect(() => old.bindLocation(location(context))).toThrow(/stale|replaced/i);
  const current = createRecordedExtractionBindings(replacement, { storageDirectory: context.storageDirectory });
  cleanups.push(() => current.close());
  expect(current.fileCount).toBe(replacement.fileCount);
  if (replacement.fileCount === 0) expect(current.bindLocation(location(context)).binding).toBe('unavailable');
});

it('retains unavailable-file identities and null hash membership without strict proof', async () => {
  const context = await setup(),
    bindings = open(context);
  const missing = context.native.files.find((file) => file.captured.kind === 'unavailable')!;
  expect(missing).toBeDefined();
  expect(bindings.candidate.captured.get(missing.canonicalPath)).toBeNull();
  const loc = { ...location(context), canonicalPath: missing.canonicalPath, textHash: 'example' };
  expect(bindings.bindLocation(loc)).toEqual(createCapturedLocationBinder(context.native.files)(loc));
  expect(bindings.bindLocation(loc)).toMatchObject({ fileId: missing.fileId, binding: 'unavailable' });
});

it('closes the full-file lease when the caller cancels during strict mapping', async () => {
  const context = await setup(),
    controller = new AbortController();
  const bindings = open(context, { signal: controller.signal });
  const loc = location(context);
  Object.defineProperty(loc, 'startOffset', {
    get() {
      controller.abort(new Error('Example mapping cancellation'));
      return 0;
    },
  });
  expect(() => bindings.bindLocation(loc)).toThrow(/mapping cancellation/i);
  const file = context.recorded.evidence.firstFileByCanonicalPath(context.path)!;
  if (file.captured.kind !== 'full') throw new Error('Missing full text');
  const lease = context.recorded.evidence.openText(file.captured.text);
  expect(lease.readAll(1024)).toBe(context.text);
  lease.close();
});

it('refuses changed staged bytes rather than promoting hash membership to strict proof', async () => {
  const context = await setup('immutable source ' + 'x'.repeat(70000)),
    bindings = open(context);
  const artifact = join(context.writer.directory, 'records.jsonl'),
    bytes = readFileSync(artifact);
  const textStart = bytes.indexOf(Buffer.from('immutable source '));
  expect(textStart).toBeGreaterThanOrEqual(0);
  bytes[textStart] = 120;
  writeFileSync(artifact, bytes);
  expect(bindings.candidate.captured.get(context.path)).toBe(location(context).textHash);
  expect(() => bindings.bindLocation(location(context))).toThrow();
  bindings.close();
  expect(readdirSync(context.storageDirectory)).toEqual([]);
  expect(context.db.prepare('SELECT count(*) AS n FROM session_source_envelopes').get()!.n).toBe(0);
});

it.each([10, 100])(
  'admits the complete ordered %i-file producer inventory before returning bindings',
  async (count) => {
    const context = await setup();
    const paths = Array.from({ length: count }, (_, i) => {
      const path = join(context.root, `Example-${i}.md`);
      writeFileSync(path, `example-${i}`);
      return path;
    });
    const request = { projectRoot: context.root, filePaths: paths };
    const native = await captureSourceEvidence(request);
    const stepId = createStep(context.db, context.sessionId, 'analyze extract', {});
    const writer = beginCapturedSource(context.db, { sessionId: context.sessionId, extractionStepId: stepId });
    cleanups.push(() => writer.abort());
    const recorded = await captureSourceEvidenceRecords(writer, { ...request, inventory: native.inventory });
    const bindings = createRecordedExtractionBindings(recorded, { storageDirectory: context.storageDirectory });
    cleanups.push(() => bindings.close());
    expect(bindings.fileCount).toBe(native.files.length);
    expect(bindings.fileCount).toBeGreaterThanOrEqual(count);
    for (const file of native.files) expect(bindings.compiler.captured.get(file.canonicalPath)).toBe(file.textHash);
    bindings.close();
    expect(readdirSync(context.storageDirectory)).toEqual([]);
  },
);

it.each([0, -1, Number.NaN, 8 * 1024 * 1024 + 1])(
  'rejects invalid full-file admission %s before allocating an index',
  async (maximumFileBytes) => {
    const context = await setup();
    expect(() =>
      createRecordedExtractionBindings(context.recorded, {
        storageDirectory: context.storageDirectory,
        maximumFileBytes,
      }),
    ).toThrow(RangeError);
    expect(readdirSync(context.storageDirectory)).toEqual([]);
  },
);

it('invalidates earlier producer bindings before replacement acquisition can mutate the spool', async () => {
  const context = await setup(),
    bindings = open(context);
  const replacement = captureSourceEvidenceRecords(context.writer, {
    ...context.request,
    inventory: context.native.inventory,
  });
  try {
    expect(() => bindings.compiler.captured.get(context.path)).toThrow(/stale|replaced/i);
  } finally {
    await replacement;
  }
});

it('reads each admitted file once while binding many locations in it', async () => {
  const context = await setup('first line\nsecond line\nthird line'),
    bindings = open(context);
  const reads = vi.spyOn(context.writer, 'openStagedText');
  const nativeBind = createCapturedLocationBinder(context.native.files);
  for (const offset of [0, 12, 24, 30]) {
    const loc = location(context, offset);
    expect(bindings.bindLocation(loc)).toEqual(nativeBind(loc));
  }
  expect(reads).toHaveBeenCalledTimes(1);
});
