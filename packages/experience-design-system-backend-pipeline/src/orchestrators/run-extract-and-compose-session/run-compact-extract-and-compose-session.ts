import { getPipelineDbPath } from '../../persistence/src/session/repositories/db.js';
import {
  bindAnalyticsSessionId,
  emitSessionStarted,
  enrichCommandResult,
  isPipelineAnalyticsChild,
} from '../../analytics/index.js';
import { runSourceAnalysis } from '../../source-analysis/run.js';
import { withImportDiscoveryUse } from '../../import-discovery/run.js';
import { throwIfAborted } from '../../helpers/abort.js';
import {
  assertCompactExtractionResult,
  type CompactExtractionInput,
  type CompactExtractAndComposeSessionRequest,
  type CompactExtractAndComposeSessionResponse,
} from './compact-types.js';

export type {
  CompactExtractAndComposeSessionRequest,
  CompactExtractAndComposeSessionResponse,
  BoundedWarningSummary,
} from './compact-types.js';

export async function runCompactExtractAndComposeSession(
  request: CompactExtractAndComposeSessionRequest,
): Promise<CompactExtractAndComposeSessionResponse> {
  throwIfAborted(request.signal);
  const issued = request.discoveryHandle;
  const discoveryHandle = issued
    ? { version: issued.version, discoveryId: issued.discoveryId, sha256: issued.sha256, fileCount: issued.fileCount }
    : undefined;
  const legacySources = discoveryHandle
    ? {}
    : {
        ...(request.filePaths !== undefined ? { filePaths: request.filePaths } : {}),
        ...(request.sourceInventory !== undefined ? { sourceInventory: request.sourceInventory } : {}),
      };
  const input: CompactExtractionInput = {
    dbPath: getPipelineDbPath(),
    projectPath: request.projectPath,
    outDir: request.outDir,
    promptOverrides: request.promptOverrides,
    noCache: request.noCache,
    ...(discoveryHandle ? { discoveryHandle } : {}),
    ...legacySources,
    ...(request.evidenceFilePaths !== undefined ? { evidenceFilePaths: request.evidenceFilePaths } : {}),
    ...(request.resolveUnreachable !== undefined ? { resolveUnreachable: request.resolveUnreachable } : {}),
  };
  const execute = async () => {
    const result = await runSourceAnalysis('extractAndComposeImport', input, {
      signal: request.signal,
      onImportProgress: request.onProgress,
      onActivity: (activity) => request.onProgress?.({ kind: 'source', phase: 'validating', activity }),
      onSessionCreated: async (sessionId) => {
        throwIfAborted(request.signal);
        await request.onSessionCreated?.(sessionId);
        throwIfAborted(request.signal);
        await bindAnalyticsSessionId(sessionId);
        throwIfAborted(request.signal);
        if (!isPipelineAnalyticsChild()) await emitSessionStarted('import');
        throwIfAborted(request.signal);
      },
    });
    assertCompactExtractionResult(result);
    throwIfAborted(request.signal);
    enrichCommandResult({ extracted_component_count: result.componentCount });
    return result;
  };
  return discoveryHandle ? withImportDiscoveryUse(discoveryHandle, execute) : execute();
}
