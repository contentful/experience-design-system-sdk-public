import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSourceAnalysis } from '../../src/source-analysis/run.js';
import { withGenerationMemoryObservation } from '../../src/memory/generation-memory-mode.js';
import { withImportProfileDirectory } from '../../src/profiling/import-profile.js';
import { defaultTransportLimits } from '../../src/source-analysis/isolation/transport.js';

afterEach(() => vi.restoreAllMocks());
it('propagates observational request admission through the real indexExploration child and worker', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'generation-observation-'));
  try {
    const diagnostics = join(directory, 'diagnostics');
    const request = { directory, input: { source: 'x'.repeat(600000) } };
    vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(defaultTransportLimits.parentRssLimitBytes);
    await expect(runSourceAnalysis('indexExploration', request)).rejects.toMatchObject({
      failure: { reason: 'parent-pressure', scope: 'request' },
    });
    const result = await withImportProfileDirectory(diagnostics, () =>
      withGenerationMemoryObservation(() => runSourceAnalysis('indexExploration', request)),
    );
    expect(result.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(result.bytes).toBeGreaterThan(600000);
    const records = (
      await Promise.all(
        (await readdir(diagnostics))
          .filter((name) => name.startsWith('memory-bounds.'))
          .map((name) => readFile(join(diagnostics, name), 'utf8')),
      )
    ).flatMap((text) =>
      text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        bound: 'parent-pressure',
        operation: 'indexExploration',
        scope: 'request',
        pid: process.pid,
      }),
    );
    expect(
      records.some(
        (record) => record.bound === 'transport-bytes' && record.scope === 'request' && record.pid !== process.pid,
      ),
    ).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
