import { getPipelineDbPath } from '../../persistence/src/session/repositories/db.js';
import {
  bindAnalyticsSessionId,
  emitSessionStarted,
  enrichCommandResult,
  isPipelineAnalyticsChild,
} from '../../analytics/index.js';
import { runSourceAnalysis } from '../../source-analysis/run.js';
import { resolveImportDiscovery } from '../../import-discovery/run.js';
import { runExtractAndComposeSessionCore } from './run-extract-and-compose-session-core.js';
import { captureComposeAndPublishExtractionSource } from '../../steps/extraction/source-evidence/capture-compose-and-publish.js';
import type { RunExtractAndComposeSessionRequest, RunExtractAndComposeSessionResponse } from './types.js';

export type {
  ExtractAndComposeProgress,
  RunExtractAndComposeSessionRequest,
  RunExtractAndComposeSessionResponse,
} from './types.js';
export { runCompactExtractAndComposeSession } from './run-compact-extract-and-compose-session.js';

/** @deprecated Use `runCompactExtractAndComposeSession`; the full response can exceed the task result limit on large projects. */
export async function runExtractAndComposeSession(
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
