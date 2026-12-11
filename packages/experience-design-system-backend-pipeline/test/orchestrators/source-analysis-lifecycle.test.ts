import { beforeEach, expect, it, vi } from 'vitest';
import { createAbortError } from '../../src/helpers/abort.js';
import { ImportMemoryCapacityError } from '../../src/memory/evidence-memory-errors.js';
import { SourceIsolationError } from '../../src/source-analysis/isolation/errors.js';

const { isolate, acquire, estimate, release } = vi.hoisted(() => ({
  isolate: vi.fn(),
  acquire: vi.fn(),
  estimate: vi.fn(),
  release: vi.fn(),
}));
vi.mock('../../src/source-analysis/isolation/run.js', () => ({ runIsolatedSourceAnalysis: isolate }));
vi.mock('../../src/memory/evidence-worker-capacity.js', async (original) => ({
  ...(await original<object>()),
  evidenceWorkerCapacity: { acquire },
  evidenceMemoryEstimator: { estimate },
}));
vi.mock('node:worker_threads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:worker_threads')>()),
  Worker: function () {
    throw new Error('Foreground source worker must not start');
  },
}));
import { runSourceAnalysis } from '../../src/source-analysis/run.js';

beforeEach(() => {
  vi.clearAllMocks();
  acquire.mockResolvedValue({ release });
  estimate.mockReturnValue({ inputBytes: 64, queuedBytes: 128, estimatedPeakBytes: 1024 ** 3, measuredNodes: 3 });
  isolate.mockResolvedValue({ components: [], warnings: [], exclusions: [] });
});
const start = (signal?: AbortSignal, onProgress?: () => void, onActivity?: (activity: string) => void) =>
  runSourceAnalysis('extract', { filePaths: [] }, { signal, onProgress, onActivity });

it('runs source computation only through the isolated boundary and releases after joined completion', async () => {
  let complete!: (value: unknown) => void;
  isolate.mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const onProgress = vi.fn();
  const onActivity = vi.fn();
  const work = start(undefined, onProgress, onActivity);
  void work.catch(() => {});
  await vi.waitFor(() => expect(isolate).toHaveBeenCalledOnce());
  expect(release).not.toHaveBeenCalled();
  expect(isolate).toHaveBeenCalledWith(
    'extract',
    { filePaths: [] },
    expect.objectContaining({ writesSession: false, onProgress, onActivity, childRssLimitBytes: 1024 ** 3 }),
  );
  const result = { components: [], warnings: [], exclusions: [] };
  complete(result);
  expect(await work).toEqual(result);
  expect(release).toHaveBeenCalledOnce();
});

it('retains source preparation waiting progress before launching a child', async () => {
  acquire.mockImplementation(async (_kind, _signal, _attributes, request) => {
    request.onWait({ state: 'waiting' });
    request.onWait({ state: 'admitted' });
    return { release };
  });
  const onActivity = vi.fn();
  await start(undefined, undefined, onActivity);
  expect(onActivity.mock.calls).toEqual([['Waiting for preparation memory'], ['Preparing source analysis']]);
  expect(acquire).toHaveBeenCalledWith(
    'preparation',
    undefined,
    { task: 'extract' },
    expect.objectContaining({ queuedBytes: 128, independentRelease: true }),
  );
});

it('reserves child memory for lightweight source jobs without taking the serialized preparation lane', async () => {
  await runSourceAnalysis('discoverImportSource', { projectRoot: '/unused/project', discoveryId: 'discovery-1' });
  expect(acquire).toHaveBeenCalledWith(
    'validation',
    undefined,
    { task: 'discoverImportSource' },
    expect.objectContaining({ independentRelease: true }),
  );
  expect(release).toHaveBeenCalledOnce();
});

it('cancels queued work without starting a child even when admission races cancellation', async () => {
  const controller = new AbortController();
  let admitted!: (value: { release: typeof release }) => void;
  acquire.mockImplementation(
    () =>
      new Promise((resolve) => {
        admitted = resolve;
      }),
  );
  const work = start(controller.signal);
  await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
  controller.abort();
  admitted({ release });
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  expect(isolate).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
});

it('does not acquire or launch already cancelled work', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(start(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(acquire).not.toHaveBeenCalled();
  expect(isolate).not.toHaveBeenCalled();
});

it('bounds inputs before the coordinator estimator can enumerate or retain them', async () => {
  await expect(runSourceAnalysis('deduplicatePrompt', { json: 'x'.repeat(1000000) })).rejects.toMatchObject({
    code: 'SOURCE_ISOLATION_FAILURE',
    failure: { reason: 'request-too-large' },
  });
  expect(estimate).not.toHaveBeenCalled();
  expect(acquire).not.toHaveBeenCalled();
  expect(isolate).not.toHaveBeenCalled();
});

it('rejects parent pressure before estimating the payload', async () => {
  const rss = vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(2 * 1024 ** 3);
  try {
    await expect(start()).rejects.toMatchObject({ failure: { reason: 'parent-pressure' } });
  } finally {
    rss.mockRestore();
  }
  expect(estimate).not.toHaveBeenCalled();
  expect(isolate).not.toHaveBeenCalled();
});

it.each(['capacity', 'fatal', 'operation'])(
  'preserves typed %s failures and releases only acquired ownership',
  async (kind) => {
    const error =
      kind === 'capacity'
        ? new ImportMemoryCapacityError('queue-bytes-full', 4096, 100)
        : kind === 'fatal'
          ? new SourceIsolationError({
              reason: 'child-exit',
              operation: 'extract',
              scope: 'process',
              signal: 'SIGABRT',
            })
          : Object.assign(new Error('Completed source snapshot is unavailable for this session.'), {
              name: 'SourceError',
            });
    if (kind === 'capacity') acquire.mockRejectedValue(error);
    else isolate.mockRejectedValue(error);
    await expect(start()).rejects.toBe(error);
    expect(release).toHaveBeenCalledTimes(kind === 'capacity' ? 0 : 1);
  },
);

it('keeps atomic publication ownership until joined work settles and cancellation fences its result', async () => {
  const controller = new AbortController();
  let joined!: (value: unknown) => void;
  isolate.mockImplementation(
    () =>
      new Promise((resolve) => {
        joined = resolve;
      }),
  );
  const work = runSourceAnalysis(
    'storeExtraction',
    { dbPath: '/unused/example.db', sessionId: 'fixture', components: [] },
    { signal: controller.signal },
  );
  void work.catch(() => {});
  await vi.waitFor(() => expect(isolate).toHaveBeenCalledOnce());
  expect(isolate.mock.calls[0]![2]).toMatchObject({ writesSession: true, signal: controller.signal });
  controller.abort();
  expect(release).not.toHaveBeenCalled();
  joined(undefined);
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  expect(release).toHaveBeenCalledOnce();
});

it('preserves an isolated cancellation failure without a fallback', async () => {
  isolate.mockRejectedValue(createAbortError());
  await expect(start()).rejects.toMatchObject({ name: 'AbortError' });
  expect(isolate).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it('admits compact extraction once in the preparation lane and retains write draining with an independent result cap', async () => {
  await runSourceAnalysis('extractAndComposeImport', {
    dbPath: '/example/pipeline.sqlite',
    projectPath: '/example',
    outDir: '/example/output',
    filePaths: [],
    promptOverrides: [],
    noCache: true,
  });
  expect(acquire).toHaveBeenCalledOnce();
  expect(acquire).toHaveBeenCalledWith(
    'preparation',
    undefined,
    { task: 'extractAndComposeImport' },
    expect.objectContaining({ independentRelease: true, process: 'child' }),
  );
  expect(isolate).toHaveBeenCalledWith(
    'extractAndComposeImport',
    expect.anything(),
    expect.objectContaining({
      writesSession: true,
      resultTransportLimits: expect.objectContaining({ maxBytes: 64 * 1024 }),
    }),
  );
  expect(release).toHaveBeenCalledOnce();
});

it('rejects foreign compact input fields before estimating, acquiring or dispatching', async () => {
  const input = {
    dbPath: '/example/pipeline.sqlite',
    projectPath: '/example',
    outDir: '/example/output',
    filePaths: [],
    promptOverrides: [],
    noCache: true,
    agent: 'example',
  };
  await expect(runSourceAnalysis('extractAndComposeImport', input)).rejects.toThrow(
    'Invalid compact extraction request',
  );
  expect(estimate).not.toHaveBeenCalled();
  expect(acquire).not.toHaveBeenCalled();
  expect(isolate).not.toHaveBeenCalled();
});

it('projects an opaque discovery request without shadowed legacy graphs or foreign handle fields', async () => {
  const { runCompactExtractAndComposeSession } =
    await import('../../src/orchestrators/run-extract-and-compose-session/run-compact-extract-and-compose-session.js');
  const { DEFAULT_SOURCE_DISCOVERY_LIMITS } = await import('../../src/steps/extraction/source-evidence/discovery.js');
  isolate.mockResolvedValue({
    sessionId: 'fixture-session',
    componentCount: 1,
    scannedFileCount: 1,
    compositionPhase: 'done',
    sourceEvidenceHandle: {
      envelopeId: 'fixture-envelope',
      digest: 'a'.repeat(64),
      extractionStepId: 1,
      coverage: 'partial',
      readiness: 'ready',
    },
    warnings: {
      extractionAndQuality: { totalCount: 0, samples: [], omittedCount: 0, truncatedCount: 0 },
      composition: { totalCount: 0, samples: [], omittedCount: 0, truncatedCount: 0 },
      conflictCount: 0,
    },
  });
  const handle = {
    version: 1 as const,
    discoveryId: '00000000-0000-0000-0000-000000000001',
    sha256: 'b'.repeat(64),
    fileCount: 1,
    foreign: { body: 'example' },
  };
  await runCompactExtractAndComposeSession({
    projectPath: '/example',
    outDir: '/example/output',
    promptOverrides: [],
    noCache: true,
    discoveryHandle: handle,
    filePaths: ['/example/shadowed.tsx'],
    sourceInventory: {
      schemaVersion: 1,
      projectRoot: '/example',
      selectedSourcePaths: [],
      files: [],
      packages: [],
      sourceMaps: [],
      omissions: [],
      coverage: 'unavailable',
      bounds: {
        limits: DEFAULT_SOURCE_DISCOVERY_LIMITS,
        used: {
          files: 0,
          totalBytes: 0,
          directories: 0,
          directoryEntries: 0,
          readAttempts: 0,
          depth: 0,
          discoveryMs: 0,
        },
      },
    },
  });
  const input = isolate.mock.calls[0][1];
  expect(input).not.toHaveProperty('filePaths');
  expect(input).not.toHaveProperty('sourceInventory');
  expect(input.discoveryHandle).toEqual({
    version: 1,
    discoveryId: handle.discoveryId,
    sha256: handle.sha256,
    fileCount: 1,
  });
});
