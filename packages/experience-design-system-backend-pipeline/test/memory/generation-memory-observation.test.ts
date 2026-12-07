import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  withGenerationMemoryObservation,
  withImportWorkerMemoryPolicy,
  isGenerationMemoryObservation,
} from '../../src/memory/generation-memory-mode.js';
import { estimateEvidenceMemory } from '../../src/memory/evidence-memory-estimate.js';
import { createEvidenceWorkerCapacity } from '../../src/memory/evidence-worker-capacity.js';
import { runSourceAnalysis } from '../../src/source-analysis/run.js';
import {
  defaultTransportLimits,
  measureTransportValue,
  admitParentAllocation,
} from '../../src/source-analysis/isolation/transport.js';

afterEach(() => vi.restoreAllMocks());
const policy = {
  budgetBytes: 1000,
  headroomFraction: 0,
  reservationBytes: 100,
  maxPreparing: 1,
  maxQueuedJobs: 1,
  maxQueuedBytes: 1,
};

describe('generation memory observation', () => {
  it('activates logging-only admission for Generate tasks while keeping Extract tasks bounded', async () => {
    for (const kind of ['detail', 'generate', 'mapTokens'])
      await withImportWorkerMemoryPolicy(kind, async () => {
        await Promise.resolve();
        expect(isGenerationMemoryObservation()).toBe(true);
        for (const extraction of ['components', 'tokens'])
          expect(withImportWorkerMemoryPolicy(extraction, isGenerationMemoryObservation)).toBe(false);
        expect(isGenerationMemoryObservation()).toBe(true);
      });
    expect(isGenerationMemoryObservation()).toBe(false);
  });
  it('reproduces indexExploration parent-pressure at request before child launch', async () => {
    vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(defaultTransportLimits.parentRssLimitBytes);
    await expect(runSourceAnalysis('indexExploration', {} as never)).rejects.toMatchObject({
      failure: { reason: 'parent-pressure', operation: 'indexExploration', scope: 'request' },
    });
  });
  it('allows parent pressure only within the generation operation', async () => {
    vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(defaultTransportLimits.parentRssLimitBytes);
    withGenerationMemoryObservation(() => {
      expect(() => admitParentAllocation(1024, 'indexExploration', 'request', defaultTransportLimits)).not.toThrow();
    });
    expect(() => admitParentAllocation(1024, 'extract', 'request', defaultTransportLimits)).toThrow();
  });
  it('measures complete input beyond former traversal limits', () => {
    const input = { first: { value: 'a' }, second: { value: 'b' } };
    expect(() => estimateEvidenceMemory(input, { maxNodes: 1 })).toThrow();
    const estimate = withGenerationMemoryObservation(() =>
      estimateEvidenceMemory(input, { maxNodes: 1, maxEntries: 1, maxDepth: 1 }),
    );
    expect(estimate.measuredNodes).toBe(3);
    expect(estimate.inputBytes).toBeGreaterThan(0);
    const getter = vi.fn();
    expect(() =>
      withGenerationMemoryObservation(() =>
        estimateEvidenceMemory({
          get value() {
            return getter();
          },
        }),
      ),
    ).toThrow();
    expect(getter).not.toHaveBeenCalled();
  });
  it('admits oversized byte transport but still refuses executable input', () => {
    const limits = { ...defaultTransportLimits, maxBytes: 1, maxGraphBytes: 1 };
    expect(() => measureTransportValue({ source: 'complete' }, 'indexExploration', 'request', limits)).toThrow();
    expect(
      withGenerationMemoryObservation(() =>
        measureTransportValue({ source: 'complete' }, 'indexExploration', 'request', limits),
      ),
    ).toBeGreaterThan(1);
    expect(() =>
      withGenerationMemoryObservation(() =>
        measureTransportValue({ execute: () => {} }, 'indexExploration', 'request', limits),
      ),
    ).toThrowError(expect.objectContaining({ failure: expect.objectContaining({ reason: 'unsupported-value' }) }));
  });
  it('admits generation without queueing behind retained memory or preparation lanes', async () => {
    const capacity = createEvidenceWorkerCapacity(policy, () => 0);
    const first = await capacity.acquire('preparation');
    const second = await withGenerationMemoryObservation(() =>
      capacity.acquire('preparation', undefined, undefined, { estimatedPeakBytes: 2000, queuedBytes: 2000 }),
    );
    expect(capacity.stats()).toMatchObject({ preparing: 2, waiting: 0 });
    second.release();
    first.release();
    await expect(
      capacity.acquire('preparation', undefined, undefined, { estimatedPeakBytes: 2000, queuedBytes: 2000 }),
    ).rejects.toMatchObject({ reason: 'reservation-too-large' });
  });
  it('preserves cancellation and malformed estimate rejection in generation', async () => {
    const capacity = createEvidenceWorkerCapacity(policy, () => 0);
    const controller = new AbortController();
    controller.abort();
    await expect(
      withGenerationMemoryObservation(() => capacity.acquire('preparation', controller.signal)),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      withGenerationMemoryObservation(() =>
        capacity.acquire('preparation', undefined, undefined, { estimatedPeakBytes: -1, queuedBytes: 0 }),
      ),
    ).rejects.toThrow('Invalid evidence memory estimate');
  });
});

it('retains extraction admission bounds even when an extraction call is nested in generation', async () => {
  vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(defaultTransportLimits.parentRssLimitBytes);
  await expect(
    withGenerationMemoryObservation(() => runSourceAnalysis('capture', { projectRoot: '/fixture', filePaths: [] })),
  ).rejects.toMatchObject({ failure: { reason: 'parent-pressure', operation: 'capture', scope: 'request' } });
});

it('keeps asynchronous generation policy separate from concurrent standalone callers', async () => {
  const { isGenerationMemoryObservation } = await import('../../src/memory/generation-memory-mode.js');
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const work = withGenerationMemoryObservation(async () => {
    await gate;
    expect(isGenerationMemoryObservation()).toBe(true);
    expect(estimateEvidenceMemory([{}, {}], { maxNodes: 1 }).measuredNodes).toBe(3);
  });
  expect(isGenerationMemoryObservation()).toBe(false);
  expect(() => estimateEvidenceMemory([{}, {}], { maxNodes: 1 })).toThrow();
  resume();
  await work;
  expect(isGenerationMemoryObservation()).toBe(false);
});

it('keeps bound diagnostics fixed in size and count without payload fields', async () => {
  const { observeGenerationMemoryBound } = await import('../../src/memory/generation-memory-mode.js');
  const { withImportProfileDirectory } = await import('../../src/profiling/import-profile.js');
  const { mkdtemp, readdir, readFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const directory = await mkdtemp(join(tmpdir(), 'generation-bound-logs-'));
  try {
    withImportProfileDirectory(directory, () =>
      withGenerationMemoryObservation(() => {
        for (let index = 0; index < 1000; index++)
          observeGenerationMemoryBound({
            bound: 'reservation',
            scope: 'admission',
            operation: 'indexExploration',
            estimatedBytes: index + 1000,
            limitBytes: 1,
          });
        observeGenerationMemoryBound({
          bound: 'reservation',
          scope: 'admission',
          operation: 'private payload with spaces',
          estimatedBytes: 2,
          limitBytes: 1,
        });
        for (let index = 0; index < 1000; index++)
          observeGenerationMemoryBound({
            bound: 'reservation',
            scope: 'admission',
            operation: `operation${index}`,
            estimatedBytes: 2,
            limitBytes: 1,
          });
      }),
    );
    const text = await readFile(join(directory, (await readdir(directory))[0]!), 'utf8');
    const lines = text.trim().split('\n');
    expect(lines).toHaveLength(128);
    expect(lines.filter((line) => JSON.parse(line).operation === 'indexExploration')).toHaveLength(1);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(1024);
    expect(text).not.toContain('private payload');
    expect(JSON.parse(lines[0]!)).toMatchObject({
      type: 'generation-memory-bound-exceeded',
      estimatedBytes: 1000,
      limitBytes: 1,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
