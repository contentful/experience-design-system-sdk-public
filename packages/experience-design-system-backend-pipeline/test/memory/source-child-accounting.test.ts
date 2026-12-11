import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  evidenceMemoryEstimator,
  evidenceWorkerCapacity,
  type EvidenceMemoryLease,
  type EvidenceMemoryRequest,
} from '../../src/memory/evidence-worker-capacity.js';
import { ImportMemoryCapacityError } from '../../src/memory/evidence-memory-errors.js';
import { defaultTransportLimits } from '../../src/source-analysis/isolation/transport.js';
import { deduplicatePromptInput } from '../../src/agents/prompts/helpers/deduplicate-prompt-input.js';

const fixture = vi.hoisted(() => ({
  workerEntry: undefined as URL | undefined,
  directory: '',
  transport: '',
  pid: undefined as number | undefined,
  launches: 0,
  observed: [] as { pid: number; rssBytes: number }[],
  requests: [] as EvidenceMemoryRequest[],
  duplicateOwner: undefined as EvidenceMemoryLease | undefined,
  hydrationEntered: false,
  cleanupEntered: false,
  hydrationGate: undefined as Promise<void> | undefined,
  cleanupGate: undefined as Promise<void> | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const file = await actual.open(...args);
      if (String(args[0]).startsWith(fixture.transport + '/') && String(args[0]).endsWith('/result.bin')) {
        const read = file.read.bind(file);
        file.read = (async (...readArgs: Parameters<typeof file.read>) => {
          fixture.hydrationEntered = true;
          await fixture.hydrationGate;
          return read(...readArgs);
        }) as typeof file.read;
      }
      return file;
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (String(args[0]).startsWith(fixture.transport + '/source-operation-')) {
        fixture.cleanupEntered = true;
        await fixture.cleanupGate;
      }
      return actual.rm(...args);
    },
  };
});

vi.mock('../../src/source-analysis/isolation/run.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/source-analysis/isolation/run.js')>();
  return {
    ...actual,
    runIsolatedSourceAnalysis: (...args: Parameters<typeof actual.runIsolatedSourceAnalysis>) => {
      fixture.launches++;
      return actual.runIsolatedSourceAnalysis(args[0], args[1], {
        ...args[2],
        workerEntry: fixture.workerEntry ?? args[2].workerEntry,
        childHeapMb: fixture.workerEntry ? 64 : 512,
        onMemory: (observation) => {
          fixture.pid = observation.pid;
          if (fixture.duplicateOwner) fixture.duplicateOwner.observeChildProcess(observation);
          args[2].onMemory?.(observation);
        },
      });
    },
  };
});
import { runSourceAnalysis } from '../../src/source-analysis/run.js';

let calibration: MockInstance<typeof evidenceMemoryEstimator.observe>;
const estimate = (bytes: number) => ({
  inputBytes: 128,
  queuedBytes: 256,
  estimatedPeakBytes: bytes,
  measuredNodes: 4,
});
beforeEach(async () => {
  fixture.pid = undefined;
  fixture.launches = 0;
  fixture.observed = [];
  fixture.requests = [];
  fixture.duplicateOwner = undefined;
  fixture.hydrationEntered = false;
  fixture.cleanupEntered = false;
  fixture.hydrationGate = undefined;
  fixture.cleanupGate = undefined;
  fixture.directory = await mkdtemp(join(tmpdir(), 'source-child-accounting-'));
  fixture.transport = join(fixture.directory, 'transport');
  await mkdir(fixture.transport);
  vi.stubEnv('TMPDIR', fixture.transport);
  vi.stubEnv('EDS_IMPORT_PROFILE_DIR', undefined);
  const worker = join(fixture.directory, 'worker.mjs');
  await writeFile(
    worker,
    `import { parentPort, workerData } from 'node:worker_threads';
import { writeFileSync } from 'node:fs';
const input = workerData.input;
if (workerData.kind === 'storeExtraction') {
  const retained = input.sessionId === 'large' ? Buffer.alloc(96 * 1024 ** 2, 1) : undefined;
  parentPort.postMessage({kind:'activity',activity:'Writing'});
  parentPort.on('message',()=>{});
  setTimeout(()=>{
    writeFileSync(input.dbPath, retained ? String(retained.length) : 'committed');
    parentPort.postMessage({kind:'result',result:undefined});
    parentPort.close();
  }, input.sessionId === 'large' ? 350 : 100);
} else {
  parentPort.postMessage({kind:'activity',activity:'Working'});
  setTimeout(()=>{
    parentPort.postMessage({kind:'result',result:{json:'{}',referenceCount:0,originalCharacters:2,compactCharacters:2}});
    parentPort.close();
  },100);
}
`,
  );
  fixture.workerEntry = pathToFileURL(worker);
  vi.spyOn(evidenceMemoryEstimator, 'estimate').mockReturnValue(estimate(256 * 1024 ** 2));
  calibration = vi.spyOn(evidenceMemoryEstimator, 'observe');
  const originalAcquire = evidenceWorkerCapacity.acquire.bind(evidenceWorkerCapacity);
  vi.spyOn(evidenceWorkerCapacity, 'acquire').mockImplementation(async (...args) => {
    const lease = await originalAcquire(...args);
    if (!args[2]?.task) return lease;
    fixture.requests.push(args[3]!);
    return {
      ...lease,
      observeChildProcess: (observation) => {
        lease.observeChildProcess(observation);
        fixture.observed.push(observation);
        expect(evidenceWorkerCapacity.stats()).toMatchObject({ childProcesses: 1 });
        expect(evidenceWorkerCapacity.stats().accountedChildBytes).toBeGreaterThanOrEqual(observation.rssBytes);
      },
      release: () => {
        if (fixture.pid) expect(() => process.kill(fixture.pid!, 0)).toThrow();
        expect(readdirSync(fixture.transport)).toEqual([]);
        lease.release();
      },
    };
  });
});
afterEach(async () => {
  fixture.duplicateOwner?.release();
  expect(evidenceWorkerCapacity.stats()).toMatchObject({ active: 0, waiting: 0, childProcesses: 0, reservedBytes: 0 });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(fixture.directory, { recursive: true, force: true });
});

it('charges the actual child PID and parent transport allowance without changing complete output', async () => {
  expect(await runSourceAnalysis('deduplicatePrompt', { json: '{}' })).toEqual({
    json: '{}',
    referenceCount: 0,
    originalCharacters: 2,
    compactCharacters: 2,
  });
  expect(fixture.requests).toEqual([
    expect.objectContaining({
      process: 'child',
      parentReservationBytes: defaultTransportLimits.maxBytes + defaultTransportLimits.maxGraphBytes,
    }),
  ]);
  expect(fixture.observed.length).toBeGreaterThan(0);
  expect(fixture.observed.every((sample) => sample.pid === fixture.pid && sample.pid !== process.pid)).toBe(true);
  expect(calibration).not.toHaveBeenCalled();
});

it('preserves complete actual production source-task output with owned child observations', async () => {
  fixture.workerEntry = undefined;
  vi.mocked(evidenceMemoryEstimator.estimate).mockReturnValue(estimate(1024 ** 3));
  const shared = { label: 'example', description: 'x'.repeat(512), values: [1, 2, 3] };
  const json = JSON.stringify({ first: shared, second: shared });
  expect(await runSourceAnalysis('deduplicatePrompt', { json })).toEqual(deduplicatePromptInput(json));
  expect(fixture.observed.length).toBeGreaterThan(0);
  expect(fixture.requests[0]).toMatchObject({ process: 'child' });
}, 20000);

it('calibrates only the exact underestimated work while a real atomic child exceeds its modeled grant', async () => {
  const measured = estimate(32 * 1024 ** 2);
  vi.mocked(evidenceMemoryEstimator.estimate).mockReturnValue(measured);
  const marker = join(fixture.directory, 'publication.txt');
  await runSourceAnalysis('storeExtraction', { dbPath: marker, sessionId: 'large', components: [] });
  expect(await readFile(marker, 'utf8')).toBe(String(96 * 1024 ** 2));
  expect(calibration).toHaveBeenCalledWith('source', measured, expect.any(Number));
  expect(fixture.observed.some((sample) => sample.rssBytes > measured.estimatedPeakBytes)).toBe(true);
});

it('contains an actual duplicate-PID observation refusal and joins the child before releasing its source grant', async () => {
  fixture.duplicateOwner = await evidenceWorkerCapacity.acquire('validation', undefined, undefined, {
    process: 'child',
    estimatedPeakBytes: 256 * 1024 ** 2,
    queuedBytes: 0,
    independentRelease: true,
  });
  const failure: unknown = await runSourceAnalysis('deduplicatePrompt', { json: '{}' }).catch(
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ImportMemoryCapacityError);
  expect(failure).toMatchObject({ code: 'IMPORT_MEMORY_CAPACITY', reason: 'measurement-limit' });
  expect(fixture.pid).toBeTypeOf('number');
  expect(() => process.kill(fixture.pid!, 0)).toThrow();
  expect(evidenceWorkerCapacity.stats()).toMatchObject({ active: 1, childProcesses: 1 });
  expect(calibration).not.toHaveBeenCalled();
});

it('keeps the child grant through real parent result hydration and transport cleanup after child exit', async () => {
  let hydrated!: () => void, cleaned!: () => void;
  fixture.hydrationGate = new Promise<void>((resolve) => {
    hydrated = resolve;
  });
  fixture.cleanupGate = new Promise<void>((resolve) => {
    cleaned = resolve;
  });
  const work = runSourceAnalysis('deduplicatePrompt', { json: '{}' });
  void work.catch(() => {});
  try {
    await vi.waitFor(() => expect(fixture.hydrationEntered).toBe(true));
    expect(() => process.kill(fixture.pid!, 0)).toThrow();
    expect(evidenceWorkerCapacity.stats()).toMatchObject({ active: 1, childProcesses: 1 });
    expect(evidenceWorkerCapacity.stats().reservedBytes).toBe(
      256 * 1024 ** 2 + defaultTransportLimits.maxBytes + defaultTransportLimits.maxGraphBytes,
    );
    hydrated();
    await vi.waitFor(() => expect(fixture.cleanupEntered).toBe(true));
    expect(evidenceWorkerCapacity.stats()).toMatchObject({ active: 1, childProcesses: 1 });
    expect(readdirSync(fixture.transport)).toHaveLength(1);
  } finally {
    hydrated();
    cleaned();
    await work;
  }
});

it('cancels real queued preparation before launching a child and preserves memory-wait activity', async () => {
  const held = await evidenceWorkerCapacity.acquire('preparation');
  const controller = new AbortController();
  const activity = vi.fn();
  const work = runSourceAnalysis(
    'deduplicatePrompt',
    { json: '{}' },
    { signal: controller.signal, onActivity: activity },
  );
  void work.catch(() => {});
  try {
    await vi.waitFor(() => expect(evidenceWorkerCapacity.stats().waiting).toBe(1));
    expect(activity).toHaveBeenCalledWith('Waiting for preparation memory');
    controller.abort();
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    expect(fixture.launches).toBe(0);
    expect(readdirSync(fixture.transport)).toEqual([]);
  } finally {
    held.release();
  }
});

it('joins actual read-child cancellation before releasing observed residency and transport', async () => {
  const controller = new AbortController();
  await expect(
    runSourceAnalysis(
      'deduplicatePrompt',
      { json: '{}' },
      {
        signal: controller.signal,
        onActivity: (activity) => {
          if (activity === 'Working') controller.abort();
        },
      },
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(fixture.pid).toBeTypeOf('number');
  expect(fixture.observed.length).toBeGreaterThan(0);
});

it('joins actual atomic publication on cancellation before releasing its original child grant', async () => {
  const controller = new AbortController();
  const marker = join(fixture.directory, 'publication.txt');
  await expect(
    runSourceAnalysis(
      'storeExtraction',
      { dbPath: marker, sessionId: 'example', components: [] },
      {
        signal: controller.signal,
        onActivity: (activity) => {
          if (activity === 'Writing') controller.abort();
        },
      },
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(await readFile(marker, 'utf8')).toBe('committed');
  expect(fixture.observed.length).toBeGreaterThan(0);
});

it('accounts the actual complete compact extraction process under one outer preparation reservation', async () => {
  fixture.workerEntry = undefined;
  vi.stubEnv('EDS_PIPELINE_DB_PATH', join(fixture.directory, 'pipeline.sqlite'));
  vi.stubEnv('DISABLE_ANALYTICS', '1');
  const result = await runSourceAnalysis('extractAndComposeImport', {
    dbPath: join(fixture.directory, 'pipeline.sqlite'),
    projectPath: fixture.directory,
    outDir: join(fixture.directory, 'output'),
    filePaths: [],
    promptOverrides: [],
    noCache: true,
  });
  expect(result).toMatchObject({
    componentCount: 0,
    scannedFileCount: 0,
    sourceEvidenceHandle: { readiness: 'ready' },
  });
  expect(result).not.toHaveProperty('components');
  expect(fixture.launches).toBe(1);
  expect(fixture.requests).toHaveLength(1);
  expect(fixture.observed.length).toBeGreaterThan(0);
  expect(
    fixture.observed.every((observation) => observation.pid === fixture.pid && observation.pid !== process.pid),
  ).toBe(true);
});
