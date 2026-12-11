import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { evidenceWorkerCapacity } from '../../src/memory/evidence-worker-capacity.js';
import { ImportMemoryCapacityError } from '../../src/memory/evidence-memory-errors.js';

const fixture = vi.hoisted(() => ({
  workerEntry: undefined as URL | undefined,
  pid: undefined as number | undefined,
  launches: 0,
}));
vi.mock('../../src/source-analysis/isolation/run.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/source-analysis/isolation/run.js')>();
  return {
    ...actual,
    runIsolatedSourceAnalysis: (...args: Parameters<typeof actual.runIsolatedSourceAnalysis>) => {
      fixture.launches++;
      return actual.runIsolatedSourceAnalysis(args[0], args[1], {
        ...args[2],
        workerEntry: fixture.workerEntry!,
        childHeapMb: 48,
        onMemory: ({ pid }) => {
          fixture.pid = pid;
        },
      });
    },
  };
});
import { runSourceAnalysis } from '../../src/source-analysis/run.js';

let directory: string;
let transport: string;
beforeEach(async () => {
  fixture.pid = undefined;
  fixture.launches = 0;
  directory = await mkdtemp(join(tmpdir(), 'source-runtime-owner-'));
  transport = join(directory, 'transport');
  await mkdir(transport);
  vi.stubEnv('TMPDIR', transport);
  vi.stubEnv('EDS_IMPORT_PROFILE_DIR', undefined);
  const errors = new URL('../../dist/src/source-analysis/isolation/operation-error.js', import.meta.url).href;
  const memory = new URL('../../dist/src/memory/evidence-memory-errors.js', import.meta.url).href;
  const script = join(directory, 'worker.mjs');
  await writeFile(
    script,
    `import { parentPort, workerData } from 'node:worker_threads';
import { writeFileSync } from 'node:fs';
import { encodeSourceOperationError } from ${JSON.stringify(errors)};
import { ImportMemoryCapacityError } from ${JSON.stringify(memory)};
const mode = workerData.input.json;
if (mode === 'abort') process.kill(process.pid, 'SIGABRT');
else if (mode === 'oom') { const retained = []; while (true) retained.push(new Array(1000000).fill('fixture')); }
else if (mode === 'memory') { parentPort.postMessage({kind:'error',error:encodeSourceOperationError(new ImportMemoryCapacityError('measurement-limit',4096,100,'Source measurement cannot fit.'),workerData.kind)}); parentPort.close(); }
else if (mode === 'ordinary') { parentPort.postMessage({kind:'error',error:encodeSourceOperationError(Object.assign(new Error('Completed source snapshot is unavailable for this session.'),{name:'SourceError',code:'SOURCE_UNAVAILABLE'}),workerData.kind)}); parentPort.close(); }
else if (workerData.kind === 'storeExtraction') { parentPort.postMessage({kind:'activity',activity:'Writing'}); parentPort.on('message',()=>{}); setTimeout(()=>{writeFileSync(workerData.input.dbPath,'committed');parentPort.postMessage({kind:'result',result:undefined});parentPort.close();},100); }
else { parentPort.postMessage({kind:'result',result:{json:'{}',referenceCount:0,originalCharacters:2,compactCharacters:2}}); parentPort.close(); }
`,
  );
  fixture.workerEntry = pathToFileURL(script);
  const originalAcquire = evidenceWorkerCapacity.acquire.bind(evidenceWorkerCapacity);
  vi.spyOn(evidenceWorkerCapacity, 'acquire').mockImplementation(async (...args) => {
    const lease = await originalAcquire(...args);
    if (!args[2]?.task) return lease;
    return {
      ...lease,
      release: () => {
        if (fixture.pid) expect(() => process.kill(fixture.pid!, 0)).toThrow();
        expect(readdirSync(transport)).toEqual([]);
        lease.release();
      },
    };
  });
});
afterEach(async () => {
  expect(evidenceWorkerCapacity.stats()).toMatchObject({ active: 0, waiting: 0, reservedBytes: 0 });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

it.each(['success', 'abort', 'oom'])(
  'joins the actual %s child before releasing pipeline capacity and artifacts',
  async (mode) => {
    const work = runSourceAnalysis('deduplicatePrompt', { json: mode });
    if (mode === 'success') expect(await work).toHaveProperty('json', '{}');
    else
      await expect(work).rejects.toMatchObject({
        code: 'SOURCE_ISOLATION_FAILURE',
        failure: {
          reason: mode === 'abort' ? 'child-exit' : 'child-memory',
          operation: 'deduplicatePrompt',
          ...(mode === 'abort' ? { signal: 'SIGABRT' } : {}),
        },
      });
    expect(fixture.launches).toBe(1);
    expect(fixture.pid).toBeTypeOf('number');
  },
);

it('preserves ordinary and typed memory failures through the actual pipeline child', async () => {
  await expect(runSourceAnalysis('deduplicatePrompt', { json: 'ordinary' })).rejects.toMatchObject({
    name: 'SourceError',
    code: 'SOURCE_UNAVAILABLE',
    message: 'Completed source snapshot is unavailable for this session.',
  });
  const failure: unknown = await runSourceAnalysis('deduplicatePrompt', { json: 'memory' }).catch(
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ImportMemoryCapacityError);
  expect(failure).toMatchObject({
    code: 'IMPORT_MEMORY_CAPACITY',
    reason: 'measurement-limit',
    budgetBytes: 4096,
    observedRssBytes: 100,
    message: expect.stringContaining('Source measurement cannot fit.'),
  });
});

it('removes an actually queued cancellation without launching a child or retaining transport', async () => {
  const held = await evidenceWorkerCapacity.acquire('preparation');
  const controller = new AbortController();
  const work = runSourceAnalysis('deduplicatePrompt', { json: 'success' }, { signal: controller.signal });
  try {
    await vi.waitFor(() => expect(evidenceWorkerCapacity.stats().waiting).toBe(1));
    controller.abort();
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    expect(fixture.launches).toBe(0);
    expect(readdirSync(transport)).toEqual([]);
  } finally {
    held.release();
  }
});

it('joins atomic child publication before cancellation releases the pipeline reservation', async () => {
  const controller = new AbortController();
  const marker = join(directory, 'publication.txt');
  await expect(
    runSourceAnalysis(
      'storeExtraction',
      { dbPath: marker, sessionId: 'fixture', components: [] },
      {
        signal: controller.signal,
        onActivity: (activity) => {
          if (activity === 'Writing') controller.abort();
        },
      },
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(await readFile(marker, 'utf8')).toBe('committed');
});
