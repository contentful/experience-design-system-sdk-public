import type { RawComponentDefinition } from '../../../extraction/src/types/component.js';
import type { CandidateFile } from '../../../shared/index.js';
import type { CompositionClaim } from '../helpers/edges/interchange-schema.js';
import type { ResolveMappingResult } from '../helpers/edges/resolve-mapping.js';

export type { CandidateFile };
export type SelectedCandidate = CandidateFile & { matchReason: string };

export type ApplyCompositionEdgesResult = {
  components: RawComponentDefinition[];
  warnings: string[];
  claims: CompositionClaim[];
};

export interface ResolveCompositionServiceOptions {
  components: RawComponentDefinition[];
  allFiles: Array<{ path: string; content: string }>;
  forceAgent?: boolean;
  agent?: string;
  promptOverride?: string;
  onProgress?: (phase: string) => void;
  onCacheLookup?: (cacheKey: string) => string | null;
  onCacheStore?: (cacheKey: string, stdout: string) => void;
  onWarning?: (message: string) => void;
}

export interface ResolveCompositionServiceResult extends Pick<
  ResolveMappingResult,
  'sourceCallSiteEvidence' | 'sourceCallSiteRejections' | 'sourceCallSiteCoverage' | 'sourceComposition'
> {
  components: RawComponentDefinition[];
  warnings: string[];
}

export type ComposeComponentsRequest = ResolveCompositionServiceOptions;

export type ComposeComponentsResponse = ResolveCompositionServiceResult;
