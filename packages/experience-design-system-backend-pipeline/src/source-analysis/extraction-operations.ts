import type { SourceAnalysisTask, SourceAnalysisTasks } from './types.js';
import type { ExtractionEndpointProgress } from '../steps/extraction/src/types/contract.js';
import { throwIfAborted } from '../helpers/abort.js';
import { clearOperationCaches } from '../helpers/operation-caches.js';
import type { ExtractionOperation } from '../orchestrators/run-extract-and-compose-session/run-extract-and-compose-session-core.js';

type ExtractionTask = Extract<SourceAnalysisTask, { kind: ExtractionOperation }>;
async function runExtractionOperation(
  task: ExtractionTask,
  options: {
    signal?: AbortSignal;
    onActivity?: (activity: string) => void;
    onProgress?: (progress: ExtractionEndpointProgress) => void;
  } = {},
): Promise<SourceAnalysisTasks[ExtractionOperation]['output']> {
  throwIfAborted(options.signal);
  switch (task.kind) {
    case 'extract': {
      const { extractComponents } = await import('../steps/extraction/src/controller/extract-components-endpoint.js');
      return extractComponents({ ...task.input, onProgress: options.onProgress });
    }
    case 'capture': {
      const { captureSourceEvidence } = await import('../steps/extraction/index.js');
      return captureSourceEvidence({ ...task.input, signal: options.signal });
    }
    case 'composition': {
      const [{ collectManifestDocEdges }, { collectSourceCallSiteEvidence }] = await Promise.all([
        import('../steps/composition/src/helpers/edges/manifest-doc-evidence.js'),
        import('../steps/composition/src/helpers/edges/source-call-site-evidence.js'),
      ]);
      const { files, components } = task.input;
      options.onActivity?.('Reading declared relationships from manifests and documentation…');
      const extraEdges = collectManifestDocEdges(files, components, new Set(components.map(({ name }) => name)));
      options.onActivity?.('Resolving component references and call-site evidence…');
      const sourceCallSites = collectSourceCallSiteEvidence(files, components);
      return { extraEdges, sourceCallSites };
    }
    case 'storeExtraction': {
      const { openPipelineDb, storeRawComponents } = await import('../persistence/src/session/repositories/db.js');
      const db = openPipelineDb(task.input.dbPath);
      try {
        storeRawComponents(db, task.input.sessionId, task.input.components, {
          extractionDiagnostics: task.input.extractionDiagnostics,
        });
      } finally {
        db.close();
      }
      return;
    }
  }
}

export async function executeExtractionOperation(
  ...args: Parameters<typeof runExtractionOperation>
): ReturnType<typeof runExtractionOperation> {
  try {
    return await runExtractionOperation(...args);
  } finally {
    clearOperationCaches();
  }
}

export async function runLocalExtractionOperation<K extends ExtractionOperation>(
  kind: K,
  input: SourceAnalysisTasks[K]['input'],
  options?: Parameters<typeof executeExtractionOperation>[1],
): Promise<SourceAnalysisTasks[K]['output']> {
  return (await executeExtractionOperation(
    { kind, input } as ExtractionTask,
    options,
  )) as SourceAnalysisTasks[K]['output'];
}
