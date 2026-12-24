import type {
  AgentReplyStoreLocation,
  FetchExistingEntitiesFailure,
} from '@contentful/experience-design-system-backend-pipeline';
import type { ExtractionHandoff } from '@contentful/experience-design-system-types/handoff';
import type { ImportBreakdown } from './import-breakdown.js';

// What the extraction stage needs, what it reports while it runs, and what it hands to the legacy wizard.

export interface ExtractionInput {
  projectPath: string;
  /** Where the stage writes tokens.json and the other files. Defaults to `<projectPath>/.contentful`. */
  outDir?: string;
  /** Absolute source files from the path-validation step (collectFiles output). */
  filePaths: string[];
  /** Raw tokens file the user pointed at. Empty when the import does not generate tokens (components only). */
  rawTokensPath: string;
  /** Null when the user skipped credentials: no existing-entities fetch happens. */
  credentials: { spaceId: string; environmentId: string; cmaToken: string; host: string } | null;
  agent: string;
  agentModel?: string;
  promptOverrides: string[];
  agentReplies?: AgentReplyStoreLocation;
}

type CompositionPhase = 'resolving' | 'cache-hit' | 'done' | `agent:${string}`;
type JobStatus = 'idle' | 'running' | 'complete' | 'failed';

/** Everything the extracting screen shows. One field per row. */
export interface ExtractionProgress {
  scan: { scanned: number; total: number | null } | null;
  composition: CompositionPhase;
  selection: 'running' | 'complete';
  existingEntities: JobStatus;
  tokens: JobStatus;
}

/** The label the error screen shows, as the wizard labelled it. */
type ExtractionStepName =
  | 'analyze extract'
  | 'selection agent'
  | 'generate tokens'
  | 'print tokens'
  | 'fetch existing entities'
  | `${string} auth check`;

/**
 * What the selection agent was asked and what it gave back, for the debug log. Without it a run that asks about 188
 * components and gets no decisions looks the same as one that worked. Sizes and counts only.
 */
export interface SelectionStats {
  components: number;
  /** Components sent to the agent in this run. */
  asked: number;
  prompt_chars: number;
  /** Null when the agent was not run. */
  exit_code: number | null;
  stdout_chars: number;
  stderr_chars: number;
  /** Tool calls that could be read from the agent's output. */
  tool_calls: number;
  /** The first few things in the output that could not be read as a tool call, each cut short. */
  warnings: string[];
}

export type ExtractionResult =
  | {
      ok: true;
      extraction: ExtractionHandoff;
      diagnostics?: {
        selection?: SelectionStats;
        imported?: ImportBreakdown;
        existingEntities?: FetchExistingEntitiesFailure;
      };
    }
  | { ok: false; step: ExtractionStepName; message: string };
