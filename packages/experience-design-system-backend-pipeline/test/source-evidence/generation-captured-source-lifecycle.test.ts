import { afterEach, expect, it } from 'vitest';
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
} from '../../src/persistence/src/session/repositories/db.js';
import type { SourceCapture } from '../../src/steps/extraction/source-evidence/types.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const resources: Array<{ db: DatabaseSync; directory: string; source: GenerationCapturedSource }> = [];

afterEach(async () => {
  for (const { db, directory, source } of resources.splice(0)) {
    await source.drain();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixture(signal?: AbortSignal) {
  const directory = mkdtempSync(join(tmpdir(), 'captured-source-lifecycle-'));
  const db = openPipelineDb(join(directory, 'pipeline.db'));
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const extractionStepId = createStep(db, sessionId, 'analyze extract', {});
  const payload = {
    schemaVersion: 1 as const,
    projectRoot: '/example',
    captureId: 'example-capture',
    files: ['first', 'second'].map((fileId) => {
      const text = `export const ${fileId} = 'example';\n`;
      return {
        fileId,
        canonicalPath: `/example/${fileId}.ts`,
        displayPath: `${fileId}.ts`,
        textHash: hash(text),
        captured: { kind: 'full' as const, text },
        roles: ['definition'],
        componentRefs: [{ componentId: 'owner', name: 'Example', roles: ['definition'] }],
      };
    }),
    compilerContexts: [],
    resolution: [],
    diagnostics: [],
    coverage: 'partial' as const,
    extractionByteBinding: 'unverified' as const,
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
      used: { files: 2, captureMs: 1 },
    },
  };
  const capture: SourceCapture = { ...payload, digest: hash(JSON.stringify(payload)) };
  const writer = beginCapturedSource(db, { sessionId, extractionStepId });
  const descriptor = writer.finalize({
    capture: writer.encode(capture),
    observations: writer.encode({ accepted: [], rejected: [] }),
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
  const opened = openCapturedSource(db, sessionId, descriptor.handle);
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  const source = new GenerationCapturedSource(opened.authority, { signal });
  resources.push({ db, directory, source });
  return { db, source, extractionStepId, handle: descriptor.handle };
}

it('refuses the next cached file after a suspended iterator source is drained', async () => {
  const { source } = fixture();
  const iterator = source.files('owner');
  expect(iterator.next().value?.fileId).toBe('first');
  await source.drain();
  expect(() => iterator.next()).toThrow(/closed/i);
});

it('refuses the next cached file after a suspended iterator source revision changes', () => {
  const { db, source, extractionStepId, handle } = fixture();
  const iterator = source.files('owner');
  expect(iterator.next().value?.fileId).toBe('first');
  updateStep(db, extractionStepId, 'complete', {
    sourceEnvelopeId: handle.envelopeId,
    sourceEnvelopeDigest: hash('changed'),
    sourceExtractionStepId: String(extractionStepId),
  });
  expect(() => iterator.next()).toThrow(/stale/i);
});

it('preserves cancellation while an iterator is suspended within a page', () => {
  const controller = new AbortController();
  const { source } = fixture(controller.signal);
  const iterator = source.files('owner');
  expect(iterator.next().value?.fileId).toBe('first');
  controller.abort(new Error('Example cancellation'));
  expect(() => iterator.next()).toThrow('Example cancellation');
});

it('retains complete original file metadata and ordinals during normal suspended iteration', () => {
  const { source } = fixture();
  const expected = ['first', 'second'].map((fileId) => source.byPath(`/example/${fileId}.ts`));
  const iterator = source.files('owner');
  expect(iterator.next()).toEqual({ value: expected[0], done: false });
  expect(iterator.next()).toEqual({ value: expected[1], done: false });
  expect(iterator.next()).toEqual({ value: undefined, done: true });
  expect(expected.map((file) => file?.ordinal)).toEqual([0, 1]);
});
