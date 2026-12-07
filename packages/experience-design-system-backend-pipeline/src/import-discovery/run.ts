import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { throwIfAborted } from '../helpers/abort.js';
import { evidenceMemoryEstimator, evidenceWorkerCapacity } from '../memory/evidence-worker-capacity.js';
import { profileImportAsync } from '../profiling/import-profile.js';
import { runIsolatedSourceAnalysis } from '../source-analysis/isolation/run.js';
import { defaultTransportLimits, type TransportLimits } from '../source-analysis/isolation/transport.js';
import { assertDiscoveryReleaseIdentity, discoveryCatalogueDirectory, validateDiscoveryHandle } from './store.js';
import type {
  ImportDiscoveryInput,
  ImportDiscoveryOutcome,
  ImportDiscoveryHandle,
  ImportDiscoveryTasks,
  ResolvedImportDiscovery,
} from './types.js';

const compactTransport: TransportLimits = {
  ...defaultTransportLimits,
  maxBytes: 64 * 1024,
  maxGraphBytes: 256 * 1024,
  maxNodes: 256,
  maxEntries: 2048,
};
const operations = new Map<string, Set<Promise<unknown>>>();
const releases = new Map<string, { sha256: string; fileCount: number; work: Promise<void> }>();

function owned<T>(id: string, operation: () => Promise<T>): Promise<T> {
  const active = operations.get(id) ?? new Set<Promise<unknown>>();
  operations.set(id, active);
  const work = operation();
  active.add(work);
  void work
    .finally(() => {
      active.delete(work);
      if (!active.size) operations.delete(id);
    })
    .catch(() => {});
  return work;
}

async function isolate<K extends keyof ImportDiscoveryTasks>(
  kind: K,
  input: ImportDiscoveryTasks[K]['input'],
  options: { signal?: AbortSignal; onActivity?: (activity: string) => void },
): Promise<ImportDiscoveryTasks[K]['output']> {
  throwIfAborted(options.signal);
  const limits = kind === 'discoverImportSource' ? compactTransport : defaultTransportLimits;
  const measured = evidenceMemoryEstimator.estimate('source', input);
  const memory = await evidenceWorkerCapacity.acquire(
    'preparation',
    options.signal,
    { task: kind },
    {
      ...measured,
      process: 'child',
      parentReservationBytes: limits.maxBytes + limits.maxGraphBytes,
      independentRelease: true,
      onWait: (event) =>
        options.onActivity?.(event.state === 'waiting' ? 'Waiting for discovery memory' : 'Preparing source discovery'),
    },
  );
  try {
    throwIfAborted(options.signal);
    const sibling = new URL('./worker.js', import.meta.url);
    const workerEntry = existsSync(sibling)
      ? sibling
      : new URL(
          './import-discovery/worker.js',
          import.meta.resolve('@contentful/experience-design-system-backend-pipeline'),
        );
    return await runIsolatedSourceAnalysis(kind, input, {
      ...options,
      workerEntry,
      transportLimits: limits,
      onMemory: (observation) => memory.observeChildProcess(observation),
      childRssLimitBytes: Math.min(measured.estimatedPeakBytes, 1536 * 1024 ** 2),
    });
  } finally {
    memory.release();
  }
}

export async function discoverImportSource(
  input: ImportDiscoveryInput,
  options: { signal?: AbortSignal; onActivity?: (activity: string) => void } = {},
): Promise<ImportDiscoveryOutcome> {
  throwIfAborted(options.signal);
  const discoveryId = randomUUID();
  return owned(discoveryId, () =>
    profileImportAsync('setup.fileDiscovery', async () => {
      const directory = discoveryCatalogueDirectory(discoveryId);
      await mkdir(directory, { mode: 0o700 });
      let keep = false;
      try {
        const result = await isolate('discoverImportSource', { ...input, discoveryId }, options);
        throwIfAborted(options.signal);
        keep = result.ok;
        return result;
      } finally {
        if (!keep) await rm(directory, { recursive: true, force: true });
      }
    }),
  );
}

export async function resolveImportDiscovery(
  input: { handle: ImportDiscoveryHandle; projectRoot: string },
  options: { signal?: AbortSignal } = {},
): Promise<ResolvedImportDiscovery> {
  validateDiscoveryHandle(input.handle);
  if (releases.has(input.handle.discoveryId)) throw new Error('Discovery catalogue is unavailable during release.');
  return owned(input.handle.discoveryId, () => isolate('resolveImportDiscovery', input, options));
}

export function withImportDiscoveryUse<T>(handle: ImportDiscoveryHandle, operation: () => Promise<T>): Promise<T> {
  validateDiscoveryHandle(handle);
  if (releases.has(handle.discoveryId)) throw new Error('Discovery catalogue is unavailable during release.');
  return owned(handle.discoveryId, operation);
}

export async function releaseImportDiscovery(handle: ImportDiscoveryHandle): Promise<void> {
  validateDiscoveryHandle(handle);
  const previous = releases.get(handle.discoveryId);
  if (previous) {
    if (previous.sha256 !== handle.sha256 || previous.fileCount !== handle.fileCount)
      throw new Error('Discovery identity does not match.');
    return previous.work;
  }
  const work = (async () => {
    const active = operations.get(handle.discoveryId);
    await Promise.allSettled(active ? [...active] : []);
    assertDiscoveryReleaseIdentity(handle);
    await rm(discoveryCatalogueDirectory(handle.discoveryId), { recursive: true, force: true });
  })();
  releases.set(handle.discoveryId, { sha256: handle.sha256, fileCount: handle.fileCount, work });
  void work.finally(() => releases.delete(handle.discoveryId)).catch(() => {});
  return work;
}
