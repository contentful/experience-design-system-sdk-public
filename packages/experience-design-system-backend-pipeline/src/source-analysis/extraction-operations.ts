import type { SourceAnalysisTask, SourceAnalysisTasks } from './types.js';
import type { ExtractionEndpointProgress } from '../steps/extraction/src/types/contract.js';
import { captureSourceEvidence } from '../steps/extraction/index.js';
import { extractComponents } from '../steps/extraction/src/controller/extract-components-endpoint.js';
import { collectManifestDocEdges } from '../steps/composition/src/helpers/edges/manifest-doc-evidence.js';
import { collectSourceCallSiteEvidence } from '../steps/composition/src/helpers/edges/source-call-site-evidence.js';
import {
  openPipelineDb,
  storeRawComponents,
  completeExtractionWithSourceEvidence,
} from '../persistence/src/session/repositories/db.js';
import { retryDatabaseWrite } from '../orchestrators/run-extract-and-compose-session/helpers/retry-database-write.js';
import { throwIfAborted } from '../helpers/abort.js';
import type { ExtractionOperation } from '../orchestrators/run-extract-and-compose-session/run-extract-and-compose-session-core.js';

type ExtractionTask = Extract<SourceAnalysisTask, { kind: ExtractionOperation }>;
export async function executeExtractionOperation(
  task: ExtractionTask,
  options: {
    signal?: AbortSignal;
    onActivity?: (activity: string) => void;
    onProgress?: (progress: ExtractionEndpointProgress) => void;
  } = {},
): Promise<SourceAnalysisTasks[ExtractionOperation]['output']> {
  throwIfAborted(options.signal);
  switch (task.kind) {
    case 'extract':
      return extractComponents({ ...task.input, onProgress: options.onProgress });
    case 'capture':
      return captureSourceEvidence({ ...task.input, signal: options.signal });
    case 'composition': {
      const { files, components } = task.input;
      options.onActivity?.('Reading declared relationships from manifests and documentation…');
      const extraEdges = collectManifestDocEdges(files, components, new Set(components.map(({ name }) => name)));
      options.onActivity?.('Resolving component references and call-site evidence…');
      const sourceCallSites = collectSourceCallSiteEvidence(files, components);
      return { extraEdges, sourceCallSites };
    }
    case 'storeExtraction': {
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
    case 'publishExtraction': {
      const db = openPipelineDb(task.input.dbPath);
      try {
        return await retryDatabaseWrite(() => completeExtractionWithSourceEvidence(db, task.input.extraction));
      } finally {
        db.close();
      }
    }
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
