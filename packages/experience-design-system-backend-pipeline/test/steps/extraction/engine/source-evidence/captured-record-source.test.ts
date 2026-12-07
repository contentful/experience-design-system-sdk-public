import { createHash } from 'node:crypto';
import {
  readFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CaptureRecordWorkingStore } from '../../../../../src/steps/extraction/source-evidence/capture-record-store.js';
import {
  encodeCapturedRecords,
  type UnpublishedCaptureRecords,
} from '../../../../../src/steps/extraction/source-evidence/captured-source-producer/encode-records.js';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureSourceEvidence } from '../../../../../src/steps/extraction/source-evidence/capture.js';
import { captureSourceEvidenceRecords } from '../../../../../src/steps/extraction/source-evidence/capture-records.js';
import { beginCapturedSource } from '../../../../../src/persistence/src/session/repositories/source-evidence-store/index.js';
import { ExactSourceCodec } from '../../../../../src/persistence/src/session/repositories/source-evidence-store/exact-codec.js';
import {
  createStep,
  getOrCreateSession,
  openPipelineDb,
} from '../../../../../src/persistence/src/session/repositories/db.js';
import { ImportMemoryCapacityError } from '../../../../../src/memory/evidence-memory-errors.js';
import type {
  CaptureSourceEvidenceRequest,
  SourceCapture,
} from '../../../../../src/steps/extraction/source-evidence/types.js';

vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  return {
    ...actual,
    randomUUID: (...args: Parameters<typeof actual.randomUUID>) => {
      const caller = new Error().stack?.split('\n')[2] ?? '';
      return caller.includes('captureSourceEvidenceCore')
        ? '00000000-0000-4000-8000-000000000001'
        : actual.randomUUID(...args);
    },
  };
});
const directories: string[] = [],
  databases: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(signal?: AbortSignal) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'record-capture-')));
  directories.push(directory);
  const root = join(directory, 'example');
  mkdirSync(root);
  const db = openPipelineDb(join(directory, 'fixture.sqlite'));
  databases.push(db);
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const stepId = createStep(db, sessionId, 'analyze extract', {});
  const writer = beginCapturedSource(db, { sessionId, extractionStepId: stepId, signal });
  vi.spyOn(Date, 'now').mockReturnValue(100000);
  return { root, db, stepId, writer };
}
function seal(context: ReturnType<typeof setup>, capture: UnpublishedCaptureRecords) {
  const result = context.writer.finalize({
    capture: capture.capture,
    observations: context.writer.object([
      { key: 'accepted', value: context.writer.array([]) },
      { key: 'rejected', value: context.writer.array([]) },
    ]),
    extractionByteBinding: capture.extractionByteBinding,
  });
  const codec = new ExactSourceCodec(context.writer.directory);
  try {
    return codec.materialize(codec.field({ ref: result.handle.rootRecordId }, 'capture')!) as SourceCapture;
  } finally {
    codec.close();
  }
}
async function matched(context: ReturnType<typeof setup>, input: CaptureSourceEvidenceRequest) {
  const expected = await captureSourceEvidence(input);
  const records = await captureSourceEvidenceRecords(context.writer, { ...input, inventory: expected.inventory });
  const actual = seal(context, records);
  expect(actual).toEqual(expected);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
  expect(actual.digest).toBe(records.digest);
  expect(records.fileCount).toBe(expected.files.length);
  const { digest: _digest, ...payload } = actual;
  expect(records.digest).toBe(createHash('sha256').update(JSON.stringify(payload)).digest('hex'));
  return { expected, records, actual };
}

describe('disk-backed canonical capture', () => {
  it.each([10, 100])(
    'retains exact native capture and source hashes at %i heterogeneous files without text in working metadata',
    async (count) => {
      const context = setup();
      writeFileSync(join(context.root, 'tsconfig.json'), '{"compilerOptions":{"module":"Preserve"}}');
      const paths = Array.from({ length: count }, (_, index) => {
        const path = join(context.root, `${index % 2 ? 'é' : 'View'}-${index}.md`);
        writeFileSync(path, `${index}:` + '"\\\r\n😀\ud800'.repeat(1000));
        return path;
      });
      const stage = vi.spyOn(context.writer, 'stageFile');
      const { actual } = await matched(context, {
        projectRoot: context.root,
        filePaths: paths,
        limits: { maxTotalBytes: 64 * 1024 * 1024, maxReadAttempts: 2000, maxResolverProbes: 20000 },
      });
      expect(actual.files.length).toBeGreaterThanOrEqual(count);
      expect(stage.mock.calls.length).toBeGreaterThan(count);
      for (const [key, value] of stage.mock.calls) {
        if (key.startsWith('capture:reads:') && typeof (value.value as { text?: unknown }).text !== 'undefined')
          expect(typeof (value.value as { text: unknown }).text).toBe('object');
        if (key.startsWith('capture:files:')) {
          const file = value.value as { captured: { kind: string; text?: unknown } };
          if (file.captured.kind === 'full') expect(typeof file.captured.text).toBe('object');
        }
      }
    },
  );
  it('preserves aliases, changed compiler snapshots, unavailable roots, complete cross-context association and late roles', async () => {
    const context = setup();
    for (const project of ['first', 'second']) {
      mkdirSync(join(context.root, project));
      writeFileSync(
        join(context.root, project, 'tsconfig.json'),
        '{"compilerOptions":{"baseUrl":".","paths":{"@parts/*":["parts/*"]}}}',
      );
      mkdirSync(join(context.root, project, 'parts'));
      writeFileSync(
        join(context.root, project, 'parts', 'Widget.tsx'),
        'export function Widget() { return <section/>; }',
      );
      writeFileSync(
        join(context.root, project, 'View.tsx'),
        'import {Widget as Local} from "@parts/Widget"; export const View = () => <Local/>; export const call = () => Local();',
      );
    }
    const first = join(context.root, 'first', 'parts', 'Widget.tsx'),
      second = join(context.root, 'second', 'parts', 'Widget.tsx');
    const snapshot = 'export function Widget() { return <article/>; }\r\n';
    const alias = join(context.root, 'alias.tsx');
    symlinkSync(first, alias);
    const { actual } = await matched(context, {
      projectRoot: context.root,
      filePaths: [
        alias,
        join(context.root, 'first', 'View.tsx'),
        second,
        join(context.root, 'second', 'View.tsx'),
        join(context.root, 'Missing.ts'),
      ],
      compilerSources: [
        {
          path: first,
          content: snapshot,
          textHash: createHash('sha256').update(snapshot).digest('hex'),
          configPath: join(context.root, 'first', 'tsconfig.json'),
        },
      ],
      components: [
        { componentId: 'first-widget', name: 'Widget', sourcePath: first },
        { componentId: 'second-widget', name: 'Widget', sourcePath: second },
      ],
    });
    for (const [project, owner] of [
      ['first', 'first-widget'],
      ['second', 'second-widget'],
    ]) {
      const file = actual.files.find((entry) => entry.canonicalPath === join(context.root, project!, 'View.tsx'))!;
      expect(file.componentRefs.map((ref) => ref.componentId)).toEqual([owner]);
      expect(file.componentRefs[0]!.roles).toEqual(
        expect.arrayContaining(['application', 'caller', 'reference', 'binding']),
      );
    }
    expect(actual.files.some((file) => file.captured.kind === 'unavailable')).toBe(true);
  });
  it.each(['before', 'during-staging'])(
    'aborts unpublished records and retains the pending step on cancellation %s',
    async (phase) => {
      const controller = new AbortController(),
        context = setup(controller.signal);
      const path = join(context.root, 'View.ts');
      writeFileSync(path, 'export const View = () => null;');
      if (phase === 'before') controller.abort();
      else {
        const original = context.writer.stageText.bind(context.writer);
        vi.spyOn(context.writer, 'stageText').mockImplementation((chunks, coordinates) => {
          const handle = original(chunks, coordinates);
          controller.abort();
          return handle;
        });
      }
      await expect(
        captureSourceEvidenceRecords(context.writer, {
          projectRoot: context.root,
          filePaths: [path],
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      expect(existsSync(context.writer.directory)).toBe(false);
      expect(context.db.prepare('SELECT status FROM steps WHERE id=?').get(context.stepId)!.status).toBe('pending');
    },
  );
  it('refuses a compiler file beyond its explicit admission instead of returning incomplete proof', async () => {
    const context = setup(),
      path = join(context.root, 'View.ts');
    writeFileSync(path, 'export const View = () => "' + 'a'.repeat(10000) + '";');
    await expect(
      captureSourceEvidenceRecords(
        context.writer,
        { projectRoot: context.root, filePaths: [path] },
        { maximumCompilerFileBytes: 1024 },
      ),
    ).rejects.toBeInstanceOf(ImportMemoryCapacityError);
    expect(existsSync(context.writer.directory)).toBe(false);
  });
  it('retains excerpt field/range encounter order and original UTF16 coordinates alongside unavailable files', () => {
    const context = setup();
    const store = new CaptureRecordWorkingStore(context.writer);
    const files = store.map<SourceCapture['files'][number]>('files');
    const excerpt: SourceCapture['files'][number] = {
      fileId: 'excerpt',
      canonicalPath: '/example/Excerpt.ts',
      displayPath: 'Excerpt.ts',
      textHash: createHash('sha256').update('original').digest('hex'),
      captured: { ranges: [{ endLine: 6, text: 'a'.repeat(8191) + '😀\r\n\ud800', startLine: 4 }], kind: 'excerpts' },
      roles: ['evidence'],
      componentRefs: [],
    };
    const unavailable: SourceCapture['files'][number] = {
      fileId: 'missing',
      canonicalPath: '/example/Missing.ts',
      displayPath: 'Missing.ts',
      textHash: null,
      captured: { kind: 'unavailable', reason: 'missing' },
      roles: ['evidence'],
      componentRefs: [],
    };
    files.set(excerpt.canonicalPath, excerpt);
    files.set(unavailable.canonicalPath, unavailable);
    const metadata = {
      schemaVersion: 1 as const,
      projectRoot: '/example',
      compilerContexts: [],
      resolution: [],
      diagnostics: [],
      bounds: {
        limits: {
          maxFiles: null,
          maxFileBytes: 100000,
          maxTotalBytes: 100000,
          maxImportDepth: 4,
          maxReadAttempts: 100,
          maxResolverProbes: 100,
          maxCaptureMs: 10000,
        },
        used: { files: 2, captureMs: 0 },
      },
      coverage: 'partial' as const,
      extractionByteBinding: 'unverified' as const,
      captureId: 'capture-example',
    };
    const records = encodeCapturedRecords(store, metadata, store.orderedFiles(files));
    const actual = seal(context, records);
    const { schemaVersion, projectRoot, ...tail } = metadata;
    const payload = { schemaVersion, projectRoot, files: [excerpt, unavailable], ...tail };
    expect(JSON.stringify(actual)).toBe(
      JSON.stringify({ ...payload, digest: createHash('sha256').update(JSON.stringify(payload)).digest('hex') }),
    );
  });
  it('refuses tampered staged bytes before any ready source identity exists', async () => {
    const context = setup(),
      path = join(context.root, 'View.ts');
    writeFileSync(path, 'export const View = "' + 'x'.repeat(70000) + '";');
    const stage = context.writer.stageText.bind(context.writer);
    let changed = false;
    vi.spyOn(context.writer, 'stageText').mockImplementation((chunks, coordinates) => {
      const handle = stage(chunks, coordinates);
      if (!changed) {
        changed = true;
        const artifact = join(context.writer.directory, 'records.jsonl');
        const bytes = readFileSync(artifact);
        bytes[0] = 120;
        writeFileSync(artifact, bytes);
      }
      return handle;
    });
    await expect(
      captureSourceEvidenceRecords(context.writer, { projectRoot: context.root, filePaths: [path] }),
    ).rejects.toThrow();
    expect(existsSync(context.writer.directory)).toBe(false);
    expect(context.db.prepare('SELECT count(*) AS n FROM session_source_envelopes').get()!.n).toBe(0);
    expect(context.db.prepare('SELECT status FROM steps WHERE id=?').get(context.stepId)!.status).toBe('pending');
  });
  it('exposes compact operation-local lookup with strict text leases and no source readiness', async () => {
    const context = setup(),
      path = join(context.root, 'View.ts');
    const text = 'export const View = () => "😀";\r\n';
    writeFileSync(path, text);
    const captured = await captureSourceEvidenceRecords(context.writer, {
      projectRoot: context.root,
      filePaths: [path],
    });
    const metadata = captured.evidence.firstFileByCanonicalPath(path)!;
    expect(metadata.captured.kind).toBe('full');
    if (metadata.captured.kind !== 'full') throw new Error('Missing full source');
    expect(typeof metadata.captured.text).toBe('object');
    const capturedText = metadata.captured.text;
    const lease = captured.evidence.openText(capturedText);
    try {
      expect(lease.readAll(1024)).toBe(text);
      expect(() => captured.evidence.openText(capturedText)).toThrow();
    } finally {
      lease.close();
    }
    context.writer.abort();
    expect(() => [...captured.evidence.files()]).toThrow();
    expect(context.db.prepare('SELECT count(*) AS n FROM session_source_envelopes').get()!.n).toBe(0);
  });
});
