import { withGenerationMemoryObservation } from '../memory/generation-memory-mode.js';
import { collectPreparationProgress } from '../profiling/preparation-progress.js';
import { createAbortError, throwIfAborted } from '../helpers/abort.js';
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import type { SourceAnalysisTask } from './types.js';
import { profileImportAsync, withImportProfileDirectory } from '../profiling/import-profile.js';
import { encodeSourceOperationError } from './isolation/operation-error.js';
import { SourceIsolationError } from './isolation/errors.js';
import { dirname, join } from 'node:path';
import { withPreparationCounters } from '../profiling/preparation-counters.js';

const port = parentPort;
if (!port) throw new Error('Source analysis must run in a worker thread.');
const controller = new AbortController();
let sessionBarrier: { resolve: () => void; reject: (error: unknown) => void } | undefined;
let sessionRequested = false;
port.on('message', (message: { kind: string; requestId?: number }) => {
  if (message.kind === 'abort') {
    controller.abort();
    sessionBarrier?.reject(createAbortError());
    sessionBarrier = undefined;
  } else if (message.kind === 'session-ack' && message.requestId === 1 && !controller.signal.aborted) {
    sessionBarrier?.resolve();
    sessionBarrier = undefined;
  }
});
port.on('close', () => {
  sessionBarrier?.reject(createAbortError());
  sessionBarrier = undefined;
});

function notifySessionCreated(sessionId: string): Promise<void> {
  throwIfAborted(controller.signal);
  if (sessionRequested) throw new Error('Extraction session was already announced.');
  sessionRequested = true;
  return new Promise<void>((resolve, reject) => {
    sessionBarrier = { resolve, reject };
    port!.postMessage({ kind: 'session-created', requestId: 1, sessionId });
  });
}

async function analyze(task: SourceAnalysisTask, port: MessagePort): Promise<unknown> {
  switch (task.kind) {
    case 'extractAndComposeImport': {
      const { runExtractAndComposeSessionCore } =
        await import('../orchestrators/run-extract-and-compose-session/run-extract-and-compose-session-core.js');
      const { compactExtractionResult } =
        await import('../orchestrators/run-extract-and-compose-session/compact-types.js');
      const { readDiscoveryPaths } = await import('../import-discovery/store.js');
      const { runLocalExtractionOperation } = await import('./extraction-operations.js');
      const { captureComposeAndPublishExtractionSource } =
        await import('../steps/extraction/source-evidence/capture-compose-and-publish.js');
      const result = await runExtractAndComposeSessionCore(
        {
          ...task.input,
          signal: controller.signal,
          onProgress: (progress) => port.postMessage({ kind: 'import-progress', progress }),
          onSessionCreated: notifySessionCreated,
        },
        {
          dbPath: task.input.dbPath,
          captureComposeAndPublish: captureComposeAndPublishExtractionSource,
          resolveDiscovery: async (input) => readDiscoveryPaths(input.handle, input.projectRoot),
          run: runLocalExtractionOperation,
          analytics: {
            bindSession: async (sessionId) => sessionId ?? '',
            startSession: async () => {},
            isChild: () => true,
            enrichResult: () => {},
          },
        },
      );
      return compactExtractionResult(result);
    }
    case 'discoverImportSource':
    case 'resolveImportDiscovery': {
      const { executeDiscoveryTask } = await import('../import-discovery/operations.js');
      return executeDiscoveryTask(task);
    }
    case 'indexExploration': {
      const { writeIndexedEvidence } = await import('../source-evidence/indexed-evidence/write.js');
      const prepare = () => writeIndexedEvidence({ ...task.input, signal: controller.signal });
      const saved = task.input.savedSource;
      return saved
        ? withPreparationCounters(
            {
              directory: process.env.EDS_IMPORT_PROFILE_DIR ?? join(dirname(saved.dbPath), 'import-diagnostics'),
              sessionId: saved.sessionId,
              onActivity: (activity) => port.postMessage({ kind: 'activity', activity }),
            },
            prepare,
          )
        : prepare();
    }
    case 'deduplicatePrompt': {
      const { deduplicatePromptInput } = await import('../agents/prompts/helpers/deduplicate-prompt-input.js');
      return deduplicatePromptInput(task.input.json);
    }
    case 'extract':
    case 'capture':
    case 'composition':
    case 'storeExtraction': {
      const { executeExtractionOperation } = await import('./extraction-operations.js');
      return executeExtractionOperation(task, {
        onProgress: (progress) => port.postMessage({ kind: 'progress', progress }),
        onActivity: (activity) => port.postMessage({ kind: 'activity', activity }),
      });
    }
  }
}

const task = workerData as SourceAnalysisTask & { generationMemoryObservation?: boolean };
try {
  const saved = task.kind === 'indexExploration' ? task.input.savedSource : undefined;
  const dbPath = 'dbPath' in task.input ? task.input.dbPath : (saved?.dbPath ?? process.env.EDS_PIPELINE_DB_PATH);
  const analyzeTask = () =>
    task.generationMemoryObservation ? withGenerationMemoryObservation(() => analyze(task, port)) : analyze(task, port);
  const execute = () =>
    profileImportAsync('source-analysis.task', analyzeTask, {
      task: task.kind,
      workerRole: 'source-analysis',
    });
  const result = await (dbPath
    ? withImportProfileDirectory(
        join(dirname(dbPath), 'import-diagnostics'),
        execute,
        collectPreparationProgress((steps) => port.postMessage({ kind: 'preparation-progress', steps })),
      )
    : execute());
  port.postMessage({ kind: 'result', result });
} catch (error) {
  try {
    if (error instanceof SourceIsolationError) port.postMessage({ kind: 'isolation-failure', failure: error.failure });
    else port.postMessage({ kind: 'error', error: encodeSourceOperationError(error, task.kind) });
  } catch (transportError) {
    port.postMessage({
      kind: 'isolation-failure',
      failure:
        transportError instanceof SourceIsolationError
          ? transportError.failure
          : { reason: 'task-failed', operation: task.kind, scope: 'process' },
    });
  }
} finally {
  port.close();
}
