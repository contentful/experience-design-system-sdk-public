import type { CaptureSourceEvidenceRequest, SourceCapture } from '../steps/extraction/index.js';
import type {
  ExtractComponentsRequest,
  ExtractComponentsResponse,
  ExtractionEndpointProgress,
} from '../steps/extraction/src/types/contract.js';
import type { RawComponentDefinition } from '../steps/extraction/src/types/component.js';
import type { CompositionEdge } from '../steps/composition/src/helpers/edges/interchange-schema.js';
import type {
  SourceCallSiteComponent,
  SourceCallSiteEvidenceResult,
} from '../steps/composition/src/helpers/edges/source-call-site-evidence.js';
import type { DeduplicatedPromptInput } from '../agents/prompts/helpers/deduplicate-prompt-input.js';
import type { ImportDiscoveryTasks } from '../import-discovery/types.js';
import type { SourceEvidenceHandle } from '../persistence/src/session/repositories/db.js';

export interface SourceAnalysisTasks extends ImportDiscoveryTasks {
  extractAndComposeImport: {
    input: import('../orchestrators/run-extract-and-compose-session/compact-types.js').CompactExtractionInput;
    output: import('../orchestrators/run-extract-and-compose-session/compact-types.js').CompactExtractAndComposeSessionResponse;
  };
  storeExtraction: {
    input: {
      dbPath: string;
      sessionId: string;
      components: RawComponentDefinition[];
      extractionDiagnostics?: import('../steps/extraction/src/candidates/types.js').ExtractionDiagnostics;
    };
    output: void;
  };
  publishExtraction: {
    input: {
      dbPath: string;
      extraction: Parameters<
        typeof import('../persistence/src/session/repositories/db.js').completeExtractionWithSourceEvidence
      >[1];
    };
    output: SourceEvidenceHandle;
  };
  indexExploration: {
    input: import('../source-evidence/indexed-evidence/types.js').IndexedEvidenceRequest;
    output: import('../source-evidence/indexed-evidence/types.js').IndexedEvidenceResult;
  };
  deduplicatePrompt: {
    input: { json: string };
    output: DeduplicatedPromptInput;
  };
  extract: {
    input: Pick<ExtractComponentsRequest, 'filePaths' | 'projectRoot'> & {
      opts?: Pick<NonNullable<ExtractComponentsRequest['opts']>, 'resolveUnreachable' | 'evidenceFilePaths'>;
    };
    output: ExtractComponentsResponse;
  };
  capture: {
    input: Omit<CaptureSourceEvidenceRequest, 'signal'>;
    output: SourceCapture;
  };
  composition: {
    input: { files: Array<{ path: string; content: string }>; components: SourceCallSiteComponent[] };
    output: { extraEdges: CompositionEdge[]; sourceCallSites: SourceCallSiteEvidenceResult };
  };
}

export type SourceAnalysisTask = {
  [K in keyof SourceAnalysisTasks]: { kind: K; input: SourceAnalysisTasks[K]['input'] };
}[keyof SourceAnalysisTasks];

export type SourceAnalysisReply<K extends keyof SourceAnalysisTasks> =
  | {
      kind: 'preparation-progress';
      steps: readonly import('../profiling/preparation-progress.js').PreparationStepProgress[];
    }
  | {
      kind: 'import-progress';
      progress: import('../orchestrators/run-extract-and-compose-session/types.js').ExtractAndComposeProgress;
    }
  | { kind: 'session-created'; requestId: number; sessionId: string }
  | { kind: 'progress'; progress: ExtractionEndpointProgress }
  | { kind: 'activity'; activity: string }
  | { kind: 'result'; result: SourceAnalysisTasks[K]['output'] }
  | { kind: 'error'; error: { name: string; message: string } };
