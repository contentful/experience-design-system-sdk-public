import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeCapturedSource } from '../../../../../src/steps/extraction/source-evidence/captured-source-producer/index.js';
import {
  beginCapturedSource,
  openCapturedSource,
} from '../../../../../src/persistence/src/session/repositories/source-evidence-store/index.js';
import { ExactSourceCodec } from '../../../../../src/persistence/src/session/repositories/source-evidence-store/exact-codec.js';
import {
  openPipelineDb,
  getOrCreateSession,
  createStep,
  updateStep,
} from '../../../../../src/persistence/src/session/repositories/db.js';
import type { SourceCapture, CapturedSourceFile } from '../../../../../src/steps/extraction/source-evidence/types.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const directories: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'captured-source-producer-'));
  directories.push(directory);
  const db = openPipelineDb(join(directory, 'pipeline.sqlite'));
  databases.push(db);
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const extractionStepId = createStep(db, sessionId, 'analyze extract', {});
  const writer = beginCapturedSource(db, { sessionId, extractionStepId, envelopeId: 'source-example' });
  return { db, sessionId, extractionStepId, writer };
}
function capture(text: string, files?: CapturedSourceFile[]): SourceCapture {
  const payload = {
    schemaVersion: 1 as const,
    projectRoot: '/example',
    files: files ?? [
      {
        fileId: 'file-example',
        canonicalPath: '/example/View.ts',
        displayPath: 'View.ts',
        textHash: hash(text),
        captured: { kind: 'full' as const, text },
        roles: ['definition'],
        componentRefs: [{ componentId: 'owner-example', name: 'View', roles: ['definition'] }],
      },
    ],
    compilerContexts: [],
    resolution: [],
    diagnostics: [],
    bounds: {
      limits: {
        maxFiles: null,
        maxFileBytes: text.length * 4 + 1024,
        maxTotalBytes: text.length * 4 + 1024,
        maxImportDepth: 4,
        maxReadAttempts: 100,
        maxResolverProbes: 100,
        maxCaptureMs: 1000,
      },
      used: { files: files?.length ?? 1, captureMs: 123 },
    },
    coverage: 'partial' as const,
    extractionByteBinding: 'unverified' as const,
    captureId: 'capture-example',
  };
  return { ...payload, digest: hash(JSON.stringify(payload)) };
}
function logical(
  context: ReturnType<typeof setup>,
  source: SourceCapture,
  observations: object,
  candidates?: Record<string, string>,
) {
  return {
    schemaVersion: 1,
    envelopeId: context.writer.envelopeId,
    sessionId: context.sessionId,
    extractionStepId: context.extractionStepId,
    revision: 'source-evidence-v1',
    ...(candidates !== undefined ? { candidateDigests: candidates } : {}),
    readiness: 'ready',
    extractionByteBinding: source.extractionByteBinding,
    capture: source,
    observations,
  };
}
function publish(context: ReturnType<typeof setup>, descriptor: ReturnType<typeof encodeCapturedSource>) {
  context.writer.publish(descriptor, (handle) =>
    updateStep(
      context.db,
      context.extractionStepId,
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
}

describe('detached captured source producer', () => {
  it('encodes a large captured text without submitting the complete capture or observations to unit encoding', () => {
    const context = setup();
    const source = capture('a'.repeat(3 * 1024 * 1024));
    const observations = { accepted: [], rejected: [] };
    const expected = hash(JSON.stringify(logical(context, source, observations)));
    const encode = vi.spyOn(context.writer, 'encode');
    const originalText = context.writer.text.bind(context.writer);
    let largestChunk = 0;
    let chunkCount = 0;
    vi.spyOn(context.writer, 'text').mockImplementation((chunks) => {
      function* observed() {
        for (const chunk of chunks) {
          largestChunk = Math.max(largestChunk, chunk.length);
          chunkCount++;
          yield chunk;
        }
      }
      return originalText(observed());
    });
    const stringify = vi.spyOn(JSON, 'stringify');
    const descriptor = encodeCapturedSource(context.writer, {
      capture: source,
      observations,
      expectedLogicalDigest: expected,
    });
    expect(descriptor.handle.digest).toBe(expected);
    expect(largestChunk).toBeLessThanOrEqual(4096);
    expect(chunkCount).toBeGreaterThan(1);
    expect(encode.mock.calls.some(([value]) => value === source || value === observations)).toBe(false);
    expect(stringify.mock.calls.some(([value]) => value === source || value === observations)).toBe(false);
    expect(openCapturedSource(context.db, context.sessionId).readiness).toBe('unavailable');
    publish(context, descriptor);
    const opened = openCapturedSource(context.db, context.sessionId, descriptor.handle);
    expect(opened.readiness).toBe('ready');
    if (opened.readiness === 'ready') {
      try {
        const file = opened.authority.firstFileByPath('/example/View.ts')!;
        let offset: number | null = 0;
        const parts: string[] = [];
        while (offset !== null) {
          const page = opened.authority.readFileChunks(file, offset, 100);
          parts.push(...page.entries.map((chunk) => chunk.text));
          offset = page.nextOffset;
        }
        expect(parts.join('')).toBe(source.files[0]!.captured.kind === 'full' ? source.files[0]!.captured.text : '');
      } finally {
        opened.authority.close();
      }
    }
  });

  it('preserves native optional fields, numeric keys, source order and UTF16 escaping', () => {
    const context = setup();
    const text = 'a'.repeat(4095) + '😀\r\n"\\\ud800';
    const source = capture(text);
    source.files.push({
      fileId: 'excerpt',
      canonicalPath: '/example/Excerpt.ts',
      displayPath: 'Excerpt.ts',
      textHash: hash('original'),
      captured: { kind: 'excerpts', ranges: [{ startLine: 4, endLine: 5, text: 'line\r\n\udfff' }] },
      roles: ['evidence'],
      componentRefs: [],
    });
    source.files.push({
      fileId: 'missing',
      canonicalPath: '/example/Missing.ts',
      displayPath: 'Missing.ts',
      textHash: null,
      captured: { kind: 'unavailable', reason: 'missing' },
      roles: ['evidence'],
      componentRefs: [],
    });
    const { digest: _digest, ...payload } = source;
    source.digest = hash(JSON.stringify(payload));
    const candidates = Object.fromEntries([
      ['10', hash('10')],
      ['2', hash('2')],
      ['__proto__', hash('special')],
      ['owner-example', hash('owner')],
    ]);
    const observations = {
      accepted: [],
      rejected: [],
      metadata: { later: undefined, 10: 'ten', 2: 'two', values: [undefined, NaN, Infinity, -0] },
    };
    const expected = hash(JSON.stringify(logical(context, source, observations, candidates)));
    const descriptor = encodeCapturedSource(context.writer, {
      capture: source,
      observations,
      candidateDigests: candidates,
      expectedLogicalDigest: expected,
    });
    expect(descriptor.handle.digest).toBe(expected);
    const codec = new ExactSourceCodec(context.writer.directory);
    try {
      const root = { ref: descriptor.handle.rootRecordId };
      expect([...codec.fragments(root)].join('')).toBe(
        JSON.stringify(logical(context, source, observations, candidates)),
      );
      expect([...codec.entries(codec.field(root, 'candidateDigests')!)].map((entry) => entry.key)).toEqual(
        Object.keys(candidates),
      );
    } finally {
      codec.close();
      context.writer.abort();
    }
  });

  it('cleans an unsupported source unit without publishing any source identity', () => {
    const context = setup();
    const source = capture('small');
    const getter = vi.fn(() => {
      throw new Error('getter invoked');
    });
    Object.defineProperty(source, 'unexpected', { enumerable: true, get: getter });
    expect(() =>
      encodeCapturedSource(context.writer, { capture: source, observations: { accepted: [], rejected: [] } }),
    ).toThrow();
    expect(getter).not.toHaveBeenCalled();
    expect(existsSync(context.writer.directory)).toBe(false);
    expect(context.db.prepare('SELECT count(*) AS n FROM session_source_envelopes').get()!.n).toBe(0);
    expect(context.db.prepare('SELECT status FROM steps WHERE id=?').get(context.extractionStepId)!.status).toBe(
      'pending',
    );
  });
  it.each(['cycle', 'bigint', 'function', 'custom-serialization', 'custom-prototype'] as const)(
    'refuses %s before encoding any source unit',
    (kind) => {
      const context = setup();
      const source = capture('small');
      const metadata: Record<string, unknown> = {};
      if (kind === 'cycle') metadata.self = metadata;
      else if (kind === 'bigint') metadata.value = 1n;
      else if (kind === 'function') metadata.value = () => 'ignored';
      else if (kind === 'custom-serialization') metadata.toJSON = () => 'replacement';
      else Object.setPrototypeOf(metadata, { inherited: true });
      const encode = vi.spyOn(context.writer, 'encode');
      const observations = { accepted: [], rejected: [], metadata };
      expect(() =>
        encodeCapturedSource(context.writer, {
          capture: source,
          observations,
        }),
      ).toThrow(TypeError);
      expect(encode).not.toHaveBeenCalled();
      expect(existsSync(context.writer.directory)).toBe(false);
      expect(context.db.prepare('SELECT count(*) AS n FROM session_captured_source_roots').get()!.n).toBe(0);
    },
  );

  it('refuses an oversized indivisible reference index before record encoding', () => {
    const context = setup();
    const encode = vi.spyOn(context.writer, 'encode');
    const reference = { oversized: 'x'.repeat(8 * 1024 * 1024) };
    expect(() =>
      encodeCapturedSource(context.writer, {
        capture: capture('small'),
        observations: {
          accepted: [],
          rejected: [],
          referenceIndexes: [reference as never],
        },
      }),
    ).toThrow(/reference index exceeds the compatibility unit budget/);
    expect(encode).not.toHaveBeenCalled();
    expect(existsSync(context.writer.directory)).toBe(false);
    expect(context.db.prepare('SELECT status FROM steps WHERE id=?').get(context.extractionStepId)!.status).toBe(
      'pending',
    );
  });

  it.each(['before-encoding', 'during-text'] as const)('joins cleanup after cancellation %s', (phase) => {
    const context = setup();
    const controller = new AbortController();
    const originalText = context.writer.text.bind(context.writer);
    vi.spyOn(context.writer, 'text').mockImplementation((chunks) => {
      function* cancelled() {
        for (const chunk of chunks) {
          yield chunk;
          controller.abort();
        }
      }
      return originalText(cancelled());
    });
    if (phase === 'before-encoding') controller.abort();
    expect(() =>
      encodeCapturedSource(context.writer, {
        capture: capture('x'.repeat(20000)),
        observations: { accepted: [], rejected: [] },
        signal: controller.signal,
      }),
    ).toThrow();
    expect(existsSync(context.writer.directory)).toBe(false);
    expect(context.db.prepare('SELECT count(*) AS n FROM session_source_envelopes').get()!.n).toBe(0);
    expect(context.db.prepare('SELECT status FROM steps WHERE id=?').get(context.extractionStepId)!.status).toBe(
      'pending',
    );
  });

  it('rejects a stale logical digest without publishing any source rows', () => {
    const context = setup();
    expect(() =>
      encodeCapturedSource(context.writer, {
        capture: capture('small'),
        observations: { accepted: [], rejected: [] },
        expectedLogicalDigest: hash('other'),
      }),
    ).toThrow(/logical digest mismatch/);
    expect(existsSync(context.writer.directory)).toBe(false);
    expect(context.db.prepare('SELECT count(*) AS n FROM session_source_envelopes').get()!.n).toBe(0);
  });

  it('keeps absent candidate digests absent and retains all global observations in sealed original order', () => {
    const context = setup();
    const source = capture('small');
    const observations = {
      accepted: [{ owner: 'unselected', value: 1 }],
      rejected: [{ owner: 'other' }],
      composition: { claims: [], conflicts: [] },
    };
    const descriptor = encodeCapturedSource(context.writer, { capture: source, observations: observations as never });
    const codec = new ExactSourceCodec(context.writer.directory);
    try {
      const root = { ref: descriptor.handle.rootRecordId };
      expect(codec.field(root, 'candidateDigests')).toBeUndefined();
      expect(codec.materialize(codec.field(root, 'observations')!)).toEqual(observations);
      expect([...codec.fragments(root)].join('')).toBe(JSON.stringify(logical(context, source, observations)));
    } finally {
      codec.close();
      context.writer.abort();
    }
  });
});
