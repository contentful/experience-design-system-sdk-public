import { describe, expect, it, vi } from 'vitest';
import { registerOperationCache } from '../../src/helpers/operation-caches.js';
import { runLocalExtractionOperation } from '../../src/source-analysis/extraction-operations.js';

describe('extraction operation caches', () => {
  it('clears registered caches after an operation, also when it fails', async () => {
    const clear = vi.fn();
    registerOperationCache(clear);
    await runLocalExtractionOperation('composition', { files: [], components: [] });
    expect(clear).toHaveBeenCalledTimes(1);
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      runLocalExtractionOperation('composition', { files: [], components: [] }, { signal: aborted.signal }),
    ).rejects.toThrow();
    expect(clear).toHaveBeenCalledTimes(2);
  });
});
