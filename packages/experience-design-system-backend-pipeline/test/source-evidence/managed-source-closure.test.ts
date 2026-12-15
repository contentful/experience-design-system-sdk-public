import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import * as closure from '../../src/persistence/src/session/repositories/source-closure-binding.js';
import {
  prepareExtractionSourceCompletion,
  bindPreparedExtractionRows,
} from '../../src/persistence/src/session/repositories/extraction-source-completion.js';
import {
  openPipelineDb,
  getOrCreateSession,
  createStep,
  updateStep,
  writePreparedExtractionCompletion,
  type SessionSourceEnvelope,
} from '../../src/persistence/src/session/repositories/db.js';
import {
  beginCapturedSource,
  openCapturedSource,
  type CapturedSourceReader,
} from '../../src/persistence/src/session/repositories/source-evidence-store/index.js';
import { encodeCapturedSource } from '../../src/steps/extraction/source-evidence/captured-source-producer/index.js';
import { captureSourceEvidence } from '../../src/steps/extraction/source-evidence/capture.js';
import { extractReactComponents } from '../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import {
  SourceClosureCaptureBinding,
  SourceClosureEvidence,
} from '../../src/steps/extraction/source-closure/source-evidence.js';

let fixture: Awaited<ReturnType<typeof buildFixture>>;
const databases: DatabaseSync[] = [];
const readers: CapturedSourceReader[] = [];
const directories: string[] = [];
async function buildFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'managed-source-closure-fixture-')));
  const path = join(root, 'Surface.tsx');
  writeFileSync(
    path,
    'function label(value: string) { return value; } export function Surface(props: { title: string }) { return <section>{label(props.title)}</section>; }',
  );
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { jsx: 'preserve' } }));
  const extracted = await extractReactComponents([path], undefined, { projectRoot: root });
  const capture = await captureSourceEvidence({
    projectRoot: root,
    filePaths: [path],
    inventory: extracted.sourceInventory,
    compilerSources: extracted.compilerSources,
  });
  return { root, path, extracted, capture };
}
beforeAll(async () => {
  fixture = await buildFixture();
});
afterAll(() => {
  if (fixture) rmSync(fixture.root, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const reader of readers.splice(0)) reader.close();
  for (const db of databases.splice(0)) db.close();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'managed-source-closure-store-'));
  directories.push(directory);
  const db = openPipelineDb(join(directory, 'pipeline.sqlite'));
  databases.push(db);
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const stepId = createStep(db, sessionId, 'analyze extract', {});
  const prepared = prepareExtractionSourceCompletion(
    {
      components: fixture.extracted.components,
      observations: { accepted: [], rejected: [] },
      extractionDiagnostics: fixture.extracted.extractionDiagnostics,
    },
    { kind: 'capture', capture: fixture.capture },
  );
  const writer = beginCapturedSource(db, { sessionId, extractionStepId: stepId, storageDirectory: directory });
  const descriptor = encodeCapturedSource(writer, {
    capture: fixture.capture,
    observations: prepared.observations,
    candidateDigests: prepared.candidateDigests,
  });
  const identity: SourceClosureCaptureBinding = {
    captureId: fixture.capture.captureId,
    captureDigest: fixture.capture.digest,
    envelopeId: descriptor.handle.envelopeId,
    envelopeDigest: descriptor.handle.digest,
    sessionId,
    extractionStepId: stepId,
  };
  const rows = bindPreparedExtractionRows(prepared, identity);
  const handle = writer.publish(descriptor, (handle) =>
    writePreparedExtractionCompletion(db, {
      sessionId,
      stepId,
      components: rows,
      cycles: [],
      scannedFiles: ['Surface.tsx'],
      extractionDiagnostics: prepared.extractionDiagnostics,
      outputs: {
        sourceEnvelopeId: handle.envelopeId,
        sourceEnvelopeDigest: handle.digest,
        sourceExtractionStepId: String(stepId),
      },
    }),
  );
  const opened = openCapturedSource(db, sessionId, handle, { storageDirectory: directory });
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  const authority = opened.authority;
  readers.push(authority);
  const envelope = {
    ...(authority.readBoundedRecord({ ref: handle.rootRecordId }) as Omit<SessionSourceEnvelope, 'digest'>),
    digest: handle.digest,
  };
  return {
    db,
    sessionId,
    stepId,
    authority,
    evidence: rows[0]!.componentFacts!.sourceClosure!,
    native: { readiness: 'ready' as const, handle, envelope },
  };
}

describe('managed saved source closure binding', () => {
  it('exports an issuer-bound source view for the canonical saved-closure validator', () => {
    expect(closure.createCapturedClosureSource).toBeTypeOf('function');
  });

  it('preserves exact native saved-closure output using only paged hashes and scalar identities', () => {
    const { authority, evidence, native } = setup();
    const reads = vi.spyOn(authority, 'readBoundedRecord');
    const text = vi.spyOn(authority, 'readFileChunks');
    const source = closure.createCapturedClosureSource(authority);
    try {
      const before = JSON.stringify(evidence);
      const managed = closure.validateSavedSourceClosure(evidence, source);
      expect(JSON.stringify(managed)).toBe(JSON.stringify(closure.validateSavedSourceClosure(evidence, native)));
      expect(managed.binding).toBe('verified');
      expect(source.captureBinding).toEqual(evidence.captureBinding);
      expect(reads).not.toHaveBeenCalled();
      expect(text).not.toHaveBeenCalled();
      expect(JSON.stringify(evidence)).toBe(before);
    } finally {
      source.close();
    }
  });

  it.each(['captureId', 'captureDigest', 'envelopeId', 'envelopeDigest', 'sessionId', 'extractionStepId'] as const)(
    'withholds a %s mismatch exactly as native validation does',
    (key) => {
      const { authority, evidence, native } = setup();
      const source = closure.createCapturedClosureSource(authority);
      try {
        const changed = structuredClone(evidence);
        if (key === 'extractionStepId') changed.captureBinding![key]++;
        else changed.captureBinding![key] += '-other';
        const actual = closure.validateSavedSourceClosure(changed, source);
        expect(actual).toEqual(closure.validateSavedSourceClosure(changed, native));
        expect(actual.reason).toBe('capture-envelope-mismatch');
      } finally {
        source.close();
      }
    },
  );

  it('requires the original live issued view rather than a copied ready-looking value', () => {
    const { authority, evidence } = setup();
    const source = closure.createCapturedClosureSource(authority);
    try {
      expect(() => closure.validateSavedSourceClosure(evidence, { ...source })).toThrow(
        'Unissued captured closure source',
      );
      expect(Object.isFrozen(source)).toBe(true);
      expect(Object.isFrozen(source.captureBinding)).toBe(true);
      expect(Object.isFrozen(source.hashes)).toBe(true);
      expect(Object.isFrozen(source.hashes.captured)).toBe(true);
    } finally {
      source.close();
    }
  });

  it('releases its indexes idempotently and preserves the caller-owned reader', () => {
    const { authority, evidence } = setup();
    const source = closure.createCapturedClosureSource(authority);
    source.close();
    source.close();
    expect(() => closure.validateSavedSourceClosure(evidence, source)).toThrow('closed');
    expect(authority.pageFiles().total).toBe(fixture.capture.files.length);
  });

  it('fences a source whose completed step changed after view issuance', () => {
    const { db, stepId, authority, evidence } = setup();
    const source = closure.createCapturedClosureSource(authority);
    try {
      updateStep(db, stepId, 'failed', {}, 'example');
      expect(() => closure.validateSavedSourceClosure(evidence, source)).toThrow('Stale captured source authority');
    } finally {
      source.close();
    }
  });

  it('refuses a closed reader or cancellation before and after issuance', () => {
    const { authority, evidence } = setup();
    const controller = new AbortController();
    const source = closure.createCapturedClosureSource(authority, { signal: controller.signal });
    try {
      controller.abort(new Error('source cancelled'));
      expect(() => closure.validateSavedSourceClosure(evidence, source)).toThrow('source cancelled');
      expect(() => closure.createCapturedClosureSource(authority, { signal: controller.signal })).toThrow(
        'source cancelled',
      );
    } finally {
      source.close();
    }
    authority.close();
    expect(() => closure.createCapturedClosureSource(authority)).toThrow('closed');
  });

  it('preserves the native unavailable reason without source authority', () => {
    const { evidence } = setup();
    const unavailable = closure.validateSavedSourceClosure(evidence as SourceClosureEvidence, {
      readiness: 'unavailable',
      reason: 'example-unavailable',
    });
    expect(unavailable.reason).toBe('example-unavailable');
    expect(unavailable.binding).toBe('unavailable');
  });
});
