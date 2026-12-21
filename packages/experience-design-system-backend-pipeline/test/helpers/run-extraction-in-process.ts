import { getPipelineDbPath } from '../../src/persistence/src/session/repositories/db.js';
import {
  bindAnalyticsSessionId,
  emitSessionStarted,
  enrichCommandResult,
  isPipelineAnalyticsChild,
} from '../../src/analytics/index.js';
import { runSourceAnalysis } from '../../src/source-analysis/run.js';
import { resolveImportDiscovery } from '../../src/import-discovery/run.js';
import { runExtractAndComposeSessionCore } from '../../src/orchestrators/run-extract-and-compose-session/run-extract-and-compose-session-core.js';
import { captureComposeAndPublishExtractionSource } from '../../src/steps/extraction/source-evidence/capture-compose-and-publish.js';
import type {
  RunExtractAndComposeSessionRequest,
  RunExtractAndComposeSessionResponse,
} from '../../src/orchestrators/run-extract-and-compose-session/types.js';

export async function runExtractAndComposeInProcess(
  request: RunExtractAndComposeSessionRequest,
): Promise<RunExtractAndComposeSessionResponse> {
  return runExtractAndComposeSessionCore(request, {
    dbPath: getPipelineDbPath(),
    captureComposeAndPublish: captureComposeAndPublishExtractionSource,
    resolveDiscovery: resolveImportDiscovery,
    run: runSourceAnalysis,
    analytics: {
      bindSession: bindAnalyticsSessionId,
      startSession: emitSessionStarted,
      isChild: isPipelineAnalyticsChild,
      enrichResult: enrichCommandResult,
    },
  });
}
