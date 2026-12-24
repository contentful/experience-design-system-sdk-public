import type {
  ImportGenerationInput,
  ImportGenerationResult,
} from '@contentful/experience-design-system-backend-pipeline';

export type GenerationInput = ImportGenerationInput & { hasTokens: boolean };

/** One line per thing the screen shows, in the order it shows them. */
export interface GenerationProgress {
  /**
   * Components finished, out of the total, and the one being worked on. `failed` counts the finished ones that failed: the
   * run carries on through the rest. Null until the first progress line.
   */
  components: {
    done: number;
    total: number;
    current: string;
    failed: number;
    needsReview?: number;
    reused?: number;
    waits?: number;
    forwardReruns?: number;
    forwardWarnings?: number;
  } | null;
  models?: {
    done: number;
    total: number;
    current: string;
    explored: number;
    held: number;
    saved: number;
    warnings: string[];
    finished: boolean;
  } | null;
  mapTokens: 'idle' | 'running' | 'complete';
  /** Whether token mapping will run at all; unknown until the generated components have been looked at. */
  mapTokensEligible: boolean | null;
}

export type GenerationResult = ImportGenerationResult;
