import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { GenerationCapturedSource } from '../../src/source-evidence/generation-captured-source/index.js';
import {
  beginCapturedSource,
  openCapturedSource,
} from '../../src/persistence/src/session/repositories/source-evidence-store/index.js';
import {
  createStep,
  getOrCreateSession,
  openPipelineDb,
  updateStep,
  type SessionSourceEnvelope,
} from '../../src/persistence/src/session/repositories/db.js';
import { createCapturedLocationBinder } from '../../src/persistence/src/session/repositories/captured-file-lookup.js';
import { buildSharedSource, findSourceOwnerFile } from '../../src/source-evidence/shared-source.js';
import type { CapturedSourceFile, SourceCapture } from '../../src/steps/extraction/source-evidence/types.js';
import {
  storedReferenceIndex,
  type SourceReferenceIndex,
} from '../../src/steps/extraction/src/types/source-references.js';
import { CAPTURED_SOURCE_REVISION } from '../../src/persistence/src/session/repositories/source-evidence-store/types.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const resources: Array<{ db: DatabaseSync; directory: string; source: GenerationCapturedSource }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { db, directory, source } of resources.splice(0)) {
    await source.drain();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function file(id: string, owner = ''): CapturedSourceFile {
  const text = 'first\nsecond 😀\nlast\ud800';
  return {
    fileId: id,
    canonicalPath: `/example/${id}.ts`,
    displayPath: `src/${id}.ts`,
    textHash: hash(text),
    captured: { kind: 'full', text },
    roles: ['definition'],
    componentRefs: owner ? [{ componentId: owner, name: 'Example', roles: ['definition'] }] : [],
  };
}

function publish(
  files: CapturedSourceFile[],
  configure?: (capture: SourceCapture) => void,
  observations: SessionSourceEnvelope['observations'] = { accepted: [], rejected: [] },
) {
  const directory = mkdtempSync(join(tmpdir(), 'generation-source-parity-'));
  const db = openPipelineDb(join(directory, 'pipeline.db'));
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const extractionStepId = createStep(db, sessionId, 'analyze extract', {});
  const capture: SourceCapture = {
    schemaVersion: 1,
    projectRoot: '/example',
    captureId: 'example-capture',
    digest: '',
    files,
    compilerContexts: [],
    resolution: [],
    diagnostics: [],
    coverage: 'partial',
    extractionByteBinding: 'unverified',
    bounds: {
      limits: {
        maxFiles: null,
        maxFileBytes: 1048576,
        maxTotalBytes: 1048576,
        maxImportDepth: 4,
        maxReadAttempts: 100,
        maxResolverProbes: 100,
        maxCaptureMs: 1000,
      },
      used: { files: files.length, captureMs: 1 },
    },
  };
  configure?.(capture);
  const { digest: _digest, ...payload } = capture;
  capture.digest = hash(JSON.stringify(payload));
  const writer = beginCapturedSource(db, { sessionId, extractionStepId, storageDirectory: join(directory, 'records') });
  const candidateDigests = { owner: hash('example-candidate') };
  const logical = {
    schemaVersion: 1 as const,
    envelopeId: writer.envelopeId,
    sessionId,
    extractionStepId,
    revision: CAPTURED_SOURCE_REVISION,
    candidateDigests,
    readiness: 'ready' as const,
    extractionByteBinding: capture.extractionByteBinding,
    capture,
    observations,
  };
  const descriptor = writer.finalize({
    capture: writer.encode(capture),
    observations: writer.encode(observations),
    candidateDigests: writer.encode(candidateDigests),
    extractionByteBinding: capture.extractionByteBinding,
  });
  writer.publish(descriptor, (handle) =>
    updateStep(
      db,
      extractionStepId,
      'complete',
      {
        sourceEnvelopeId: handle.envelopeId,
        sourceEnvelopeDigest: handle.digest,
        sourceExtractionStepId: String(handle.extractionStepId),
      },
      undefined,
      { withinTransaction: true },
    ),
  );
  const opened = openCapturedSource(db, sessionId, descriptor.handle, { storageDirectory: join(directory, 'records') });
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  const source = new GenerationCapturedSource(opened.authority);
  resources.push({ db, directory, source });
  return {
    db,
    source,
    authority: opened.authority,
    capture,
    envelope: { ...logical, revision: 'source-evidence-v1' as const, digest: descriptor.handle.digest },
  };
}

it('matches canonical selected outgoing closure and configuration without following configuration imports', () => {
  const files = [file('owner', 'owner'), file('dependency'), file('config'), file('unrelated', 'other')];
  files[0]!.compilerContextId = 'example-context';
  const { source, envelope } = publish(files, (capture) => {
    capture.resolution = [
      { fromFileId: 'owner', specifier: './dependency', outcome: 'resolved', targetFileId: 'dependency' },
      { fromFileId: 'dependency', specifier: './owner', outcome: 'cycle', targetFileId: 'owner' },
      { fromFileId: 'config', specifier: './unrelated', outcome: 'resolved', targetFileId: 'unrelated' },
    ];
    capture.compilerContexts = [
      {
        contextId: 'example-context',
        configPath: null,
        status: 'fallback',
        referenceOutcome: 'fallback',
        configFiles: [{ fileId: 'config', textHash: files[2]!.textHash! }],
        compilerOptions: {},
        diagnostics: [],
      },
    ];
  });
  expect([...source.files('owner')].map((value) => value.fileId).sort()).toEqual(
    buildSharedSource(envelope, ['owner'])
      .files.map((value) => value.fileId)
      .sort(),
  );
  expect([...source.files('owner')].map((value) => value.fileId)).toEqual(['owner', 'dependency', 'config']);
  expect(source.candidateDigest('owner')).toBe(envelope.candidateDigests.owner);
  expect(source.handle.digest).toBe(source.handle.rootRecordId);
});

it('preserves first aliases, owner role precedence and exact canonical UTF16 binding', () => {
  const binding = file('binding', 'owner');
  binding.componentRefs[0]!.roles = ['binding'];
  const definition = file('definition', 'owner');
  const alias = { ...file('alias', 'owner'), canonicalPath: definition.canonicalPath, displayPath: 'alias.ts' };
  const { source, capture } = publish([binding, definition, alias]);
  expect(source.definition('owner')?.fileId).toBe(findSourceOwnerFile(capture, 'owner')?.fileId);
  expect(source.byPath(definition.canonicalPath)?.fileId).toBe('definition');
  expect(source.exactAlias('alias.ts', 'displayPath')?.fileId).toBe('alias');
  const binder = createCapturedLocationBinder(capture.files);
  for (const [textHash, endOffset] of [
    [definition.textHash, 12],
    [hash('changed'), 12],
    [definition.textHash, 999],
  ] as const) {
    const location = {
      fileId: null,
      canonicalPath: definition.canonicalPath,
      textHash,
      startLine: 2,
      endLine: 2,
      startOffset: 6,
      endOffset,
      binding: 'unverified' as const,
    };
    expect(source.bindLocation(location)).toEqual(binder(location));
  }
});

it('preserves full text, excerpt gaps and unavailable windows through the real authenticated reader', () => {
  const full = file('full', 'owner'),
    excerpt = file('excerpt', 'owner'),
    unavailable = file('unavailable', 'owner');
  excerpt.captured = {
    kind: 'excerpts',
    ranges: [
      { startLine: 2, endLine: 2, text: 'second 😀' },
      { startLine: 4, endLine: 4, text: 'fourth' },
    ],
  };
  unavailable.captured = { kind: 'unavailable', reason: 'example unavailable source' };
  const { source } = publish([full, excerpt, unavailable]);
  expect(source.window(source.byPath(full.canonicalPath)!, 2, 2)).toEqual({
    ranges: [{ rangeOrdinal: 0, startLine: 2, endLine: 2, text: 'second 😀' }],
    gaps: [],
  });
  expect(source.fullFile(source.byPath(full.canonicalPath)!, 4096)).toBe(
    full.captured.kind === 'full' ? full.captured.text : '',
  );
  expect(source.window(source.byPath(excerpt.canonicalPath)!, 1, 4)).toEqual({
    ranges: [
      { rangeOrdinal: 0, startLine: 2, endLine: 2, text: 'second 😀' },
      { rangeOrdinal: 1, startLine: 4, endLine: 4, text: 'fourth' },
    ],
    gaps: [
      { startLine: 1, endLine: 1 },
      { startLine: 3, endLine: 3 },
    ],
  });
  expect(source.window(source.byPath(unavailable.canonicalPath)!, 1, 2)).toEqual({
    ranges: [],
    gaps: [{ startLine: 1, endLine: 2 }],
  });
});

it('rejects stale compact source identity and forged handles without returning a window', () => {
  const { db, source, envelope } = publish([file('owner', 'owner')]);
  const handle = source.byPath('/example/owner.ts')!;
  expect(() => source.window({ ...handle, ordinal: 1 }, 1, 1)).toThrow(/unadmitted/i);
  updateStep(db, envelope.extractionStepId, 'complete', {
    sourceEnvelopeId: envelope.envelopeId,
    sourceEnvelopeDigest: hash('changed'),
    sourceExtractionStepId: String(envelope.extractionStepId),
  });
  expect(() => source.window(handle, 1, 1)).toThrow(/stale/i);
});

it('includes complete global reference locations even when their owner was not selected', () => {
  const own = file('owner', 'owner'),
    other = file('global', 'other');
  own.componentRefs[0]!.roles = [];
  const location = {
    fileId: other.fileId,
    canonicalPath: other.canonicalPath,
    textHash: other.textHash,
    startLine: 1,
    endLine: 1,
    startOffset: 0,
    endOffset: 1,
    binding: 'verified' as const,
  };
  const identity = `${location.canonicalPath}:${location.textHash}:0:1`;
  const reference = {
    id: `${identity}:value`,
    kind: 'value',
    location,
    expression: 'example',
    owner: null,
    ancestors: [],
    conditions: [],
    targets: [],
    inputs: [],
    history: [],
    arguments: [],
    reasons: ['unresolved'],
  };
  const index = {
    schemaVersion: 1,
    semantics: 'lexical-reference-observations',
    componentDeclarationId: identity,
    declaration: location,
    files: [],
    references: [reference],
    summaries: [],
    omissions: [],
    coverage: 'partial',
    limits: { maxNodes: 100, maxReferences: 100, maxDepth: 10 },
    used: { nodes: 1, references: 1, files: 0, depth: 0 },
  };
  const { source, envelope } = publish([own, other], undefined, {
    accepted: [],
    rejected: [],
    referenceIndexes: [storedReferenceIndex(index as SourceReferenceIndex).index],
  });
  expect([...source.files('owner')].map((value) => value.fileId).sort()).toEqual(
    buildSharedSource(envelope, ['owner'])
      .files.map((value) => value.fileId)
      .sort(),
  );
  expect([...source.files('owner')].map((value) => value.fileId)).toEqual(['owner', 'global']);
});

it('refuses ambiguous canonical AST replay before any full-file expansion', () => {
  const original = file('first', 'owner'),
    duplicate = file('other', 'other');
  duplicate.canonicalPath = original.canonicalPath;
  const { source, authority } = publish([original, duplicate]);
  const materialize = vi.spyOn(authority, 'readBoundedRecord');
  expect(source.replayFile(original.canonicalPath, 4096)).toBeUndefined();
  expect(materialize).not.toHaveBeenCalled();
});

it('admits only a unique exact full file for AST replay and refuses excerpts or unknown paths', () => {
  const original = file('owner', 'owner'),
    excerpt = file('excerpt', 'owner');
  excerpt.captured = { kind: 'excerpts', ranges: [{ startLine: 1, endLine: 1, text: 'first' }] };
  const { source } = publish([original, excerpt]);
  expect(source.replayFile(original.canonicalPath, 4096)).toEqual({
    canonicalPath: original.canonicalPath,
    textHash: original.textHash,
    content: original.captured.kind === 'full' ? original.captured.text : '',
    partial: false,
  });
  expect(source.replayFile(excerpt.canonicalPath, 4096)).toBeUndefined();
  expect(source.replayFile('src/owner.ts', 4096)).toBeUndefined();
  expect(source.replayFile('/example/missing.ts', 4096)).toBeUndefined();
  expect(() => source.replayFile(original.canonicalPath, 1)).toThrow(/unsupported full expansion/i);
});

it('scans a captured file once for multiple locations and preserves exact UTF16 binding', () => {
  const definition = file('definition', 'owner');
  const { authority, capture } = publish([definition]);
  const entries = vi.spyOn(authority.codec, 'entries');
  const binder = createCapturedLocationBinder(capture.files);
  const location = {
    fileId: null,
    canonicalPath: definition.canonicalPath,
    textHash: definition.textHash,
    startLine: 2,
    endLine: 2,
    startOffset: 6,
    endOffset: 12,
    binding: 'unverified' as const,
  };
  expect(authority.bindLocation(location)).toEqual(binder(location));
  const firstReadCount = entries.mock.calls.length;
  for (const changed of [{ ...location, endOffset: 14 }, { ...location, startLine: 1 }, location])
    expect(authority.bindLocation(changed)).toEqual(binder(changed));
  expect(entries.mock.calls.length).toBe(firstReadCount);
  authority.close();
  expect(() => authority.bindLocation(location)).toThrow('closed');
});

it('preserves binding when a file exceeds the bounded line-index capacity', () => {
  const definition = file('many-lines', 'owner');
  const text = 'x\n'.repeat(20000);
  definition.captured = { kind: 'full', text };
  definition.textHash = hash(text);
  const { authority, capture } = publish([definition]);
  const binder = createCapturedLocationBinder(capture.files);
  for (const startOffset of [0, 39998]) {
    const location = {
      fileId: null,
      canonicalPath: definition.canonicalPath,
      textHash: definition.textHash,
      startLine: startOffset / 2 + 1,
      endLine: startOffset / 2 + 1,
      startOffset,
      endOffset: startOffset + 1,
      binding: 'unverified' as const,
    };
    expect(authority.bindLocation(location)).toEqual(binder(location));
  }
});

it('rejects a cached binding when the saved source authority is invalidated', () => {
  const definition = file('definition', 'owner');
  const { authority, db } = publish([definition]);
  const location = {
    fileId: null,
    canonicalPath: definition.canonicalPath,
    textHash: definition.textHash,
    startLine: 2,
    endLine: 2,
    startOffset: 6,
    endOffset: 12,
    binding: 'unverified' as const,
  };
  expect(authority.bindLocation(location).binding).toBe('verified');
  db.prepare('UPDATE session_captured_source_roots SET current=0 WHERE envelope_id=?').run(authority.handle.envelopeId);
  expect(() => authority.bindLocation(location)).toThrow();
});
