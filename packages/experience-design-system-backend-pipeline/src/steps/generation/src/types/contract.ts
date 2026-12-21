import type { RawComponentDefinition } from '../../../extraction/src/types/component.js';
import type { AgentName } from '../../../../agents/index.js';
import type { CDFComponentEntry, DTCGTokenEntry } from '../../../shared/index.js';

export interface CdfGenerationFailure {
  componentName: string;
  error: string;
}

export interface RunCdfGenerationServiceOptions {
  components: RawComponentDefinition[];
  tokens?: DTCGTokenEntry[];
  agent: AgentName;
  model?: string;
  concurrency?: number;
  skillPathOverride?: string;
  skillContentOverride?: string;
  onProgress?: (componentName: string, index: number, total: number) => void;
  onWarning?: (message: string) => void;
}

export interface RunCdfGenerationServiceResult {
  components: CDFComponentEntry[];
  warnings: string[];
  failures: CdfGenerationFailure[];
}

export interface GenerateCdfComponentsRequest extends Omit<RunCdfGenerationServiceOptions, 'agent'> {
  agent?: string;
}

export type GenerateCdfComponentsResponse = RunCdfGenerationServiceResult;
