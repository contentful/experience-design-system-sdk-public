import type { RawComponentDefinition } from './component.js';
import type { ExtractorOptions } from './options.js';
import type { ExtractionDiagnostics } from '../candidates/types.js';

export type ExtractionPhase = 'extract';

export type ExtractionEndpointProgress = {
  activity?: string;
  phase: ExtractionPhase;
  filesProcessed: number;
  totalFiles: number;
  componentsFound: number;
};

export interface ExtractionEndpointRequest extends ExtractorOptions {
  readonly filePaths: readonly string[];
  onProgress?: (progress: ExtractionEndpointProgress) => void;
}

export interface ExtractionEndpointResponse {
  components: RawComponentDefinition[];
  warnings: string[];
  extractionDiagnostics?: ExtractionDiagnostics;
}

export interface ExtractComponentsRequest {
  filePaths: string[];
  projectRoot?: string;
  opts?: ExtractorOptions;
  onProgress?: (progress: ExtractionEndpointProgress) => void;
}

export type ExtractComponentsResponse = import('./component.js').ComponentExtractionResult;
