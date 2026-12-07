import {
  isGenerationMemoryObservation,
  isExtractionSourceOperation,
  withBoundedEvidenceMemory,
} from '../memory/generation-memory-mode.js';
import { INDEXED_OWNER_MEASUREMENT_LIMITS } from '../memory/evidence-memory-estimate.js';
import { dirname, join } from 'node:path';
import { SourceIsolationError } from './isolation/errors.js';
import type { PreparationStepProgress } from '../profiling/preparation-progress.js';
import {
  assertCompactExtractionInput,
  compactExtractionResultLimits,
} from '../orchestrators/run-extract-and-compose-session/compact-types.js';
import { existsSync } from 'node:fs';
import { throwIfAborted } from '../helpers/abort.js';
import type { ExtractionEndpointProgress } from '../steps/extraction/src/types/contract.js';
import type { SourceAnalysisTasks } from './types.js';
import { profileImportAsync, startImportProfileSpan, withImportProfileDirectory } from '../profiling/import-profile.js';
import {
  evidenceWorkerCapacity,
  evidenceMemoryEstimator,
  ImportMemoryCapacityError,
} from '../memory/evidence-worker-capacity.js';
import { DEFAULT_EVIDENCE_MEMORY_POLICY } from '../memory/evidence-memory-policy.js';
import { runIsolatedSourceAnalysis } from './isolation/run.js';
import { admitParentAllocation, defaultTransportLimits, measureTransportValue } from './isolation/transport.js';

export async function runSourceAnalysis<K extends keyof SourceAnalysisTasks>(
  kind: K,
  input: SourceAnalysisTasks[K]['input'],
  options: {
    signal?: AbortSignal;
    onProgress?: (progress: ExtractionEndpointProgress) => void;
    onActivity?: (activity: string) => void;
    onPreparation?: (steps: readonly PreparationStepProgress[]) => void;
    onImportProgress?: (
      progress: import('../orchestrators/run-extract-and-compose-session/types.js').ExtractAndComposeProgress,
    ) => void;
    onSessionCreated?: (sessionId: string) => void | Promise<void>;
  } = {},
): Promise<SourceAnalysisTasks[K]['output']> {
  if (isGenerationMemoryObservation() && isExtractionSourceOperation(kind))
    return withBoundedEvidenceMemory(() => runSourceAnalysis(kind, input, options));
  throwIfAborted(options.signal);
  const writesSession = ['extractAndComposeImport', 'publishExtraction', 'storeExtraction'].includes(kind);
  return profileImportAsync(
    'source-analysis.dispatch',
    async () => {
      admitParentAllocation(defaultTransportLimits.maxGraphBytes, kind, 'request', defaultTransportLimits);
      measureTransportValue({ kind, input }, kind, 'request', defaultTransportLimits);
      if (kind === 'extractAndComposeImport') assertCompactExtractionInput(input);
      const indexedOwner = kind === 'indexExploration' && 'savedSource' in input;
      const measured = evidenceMemoryEstimator.estimate('source', input, {
        calibrationKey: kind,
        ...(indexedOwner ? INDEXED_OWNER_MEASUREMENT_LIMITS : {}),
      });
      const preparation = [
        'extractAndComposeImport',
        'extract',
        'capture',
        'composition',
        'indexExploration',
        'deduplicatePrompt',
        'publishExtraction',
        'storeExtraction',
      ].includes(kind);
      const memory = await evidenceWorkerCapacity.acquire(
        preparation ? 'preparation' : 'validation',
        options.signal,
        { task: kind },
        {
          ...measured,
          process: 'child',
          parentReservationBytes: defaultTransportLimits.maxBytes + defaultTransportLimits.maxGraphBytes,
          independentRelease: true,
          onWait: (event) =>
            options.onActivity?.(
              event.state === 'waiting' ? 'Waiting for preparation memory' : 'Preparing source analysis',
            ),
        },
      );
      try {
        throwIfAborted(options.signal);
        const sibling = new URL('./worker.js', import.meta.url);
        const entry = existsSync(sibling)
          ? sibling
          : new URL(
              './source-analysis/worker.js',
              import.meta.resolve('@contentful/experience-design-system-backend-pipeline'),
            );
        const result = await runIsolatedSourceAnalysis(kind, input, {
          ...options,
          workerEntry: entry,
          writesSession,
          ...(kind === 'extractAndComposeImport' ? { resultTransportLimits: compactExtractionResultLimits } : {}),
          childRssLimitBytes: Math.min(measured.estimatedPeakBytes, 1536 * 1024 ** 2),
          onMemory: (observation) => {
            try {
              memory.observeChildProcess(observation);
              if (observation.rssBytes > measured.estimatedPeakBytes)
                evidenceMemoryEstimator.observe('source', measured, observation.rssBytes);
            } catch (error) {
              if (error instanceof ImportMemoryCapacityError) throw error;
              throw new ImportMemoryCapacityError(
                'measurement-limit',
                DEFAULT_EVIDENCE_MEMORY_POLICY.budgetBytes,
                observation.rssBytes,
                'Source child memory observations could not be admitted.',
              );
            }
          },
        });
        throwIfAborted(options.signal);
        return result;
      } finally {
        memory.release();
      }
    },
    { task: kind },
  ).catch((error: unknown) => {
    if (error instanceof ImportMemoryCapacityError) {
      error.message += ` Source task: ${kind}; admission reason: ${error.reason}.`;
      throw error;
    }
    if (error instanceof SourceIsolationError) {
      const saved =
        kind === 'indexExploration'
          ? (input as SourceAnalysisTasks['indexExploration']['input']).savedSource
          : undefined;
      const dbPath = 'dbPath' in input ? input.dbPath : (saved?.dbPath ?? process.env.EDS_PIPELINE_DB_PATH);
      if (dbPath)
        withImportProfileDirectory(join(dirname(dbPath), 'import-diagnostics'), () =>
          startImportProfileSpan('source-analysis.failure', {
            task: kind,
            stage: error.failure.reason,
            step: error.failure.scope,
            residentBytes: error.failure.observedRssBytes,
            budgetBytes: error.failure.limitBytes,
          }).end('error'),
        );
    }
    throw error;
  });
}
