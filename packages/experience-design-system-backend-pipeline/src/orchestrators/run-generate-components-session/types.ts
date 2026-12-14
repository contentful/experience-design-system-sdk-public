import type { ExistingContentfulEntities } from '../../steps/generation/src/types/existing-entities.js';
import type { AgentContextBudget, AgentRunTrace } from '../../agents/types/agent-run.js';

export type GenerateComponentsProgress =
  | { kind: 'component:review-required'; index: number; total: number; name: string; error: string }
  | {
      kind: 'component:preflight-failed';
      index: number;
      total: number;
      name: string;
      attempt: number;
      maxAttempts: number;
      error: string;
    }
  | {
      kind: 'component:started';
      index: number;
      total: number;
      name: string;
      attempt: number;
      maxAttempts: number;
    }
  | {
      kind: 'component:cached';
      index: number;
      total: number;
      name: string;
      pinned: boolean;
    }
  | {
      kind: 'component:completed';
      index: number;
      total: number;
      name: string;
      classified: number;
      excluded: number;
      slots: number;
      warnings: string[];
    }
  | {
      kind: 'component:failed';
      index: number;
      total: number;
      name: string;
      error: string;
    }
  | {
      kind: 'component:slot-renamed';
      componentName: string;
      oldName: string;
      newName: string;
    };

/** What went into one component's prompt, in characters and counts. Never the text itself. */
export interface GeneratePromptSizes {
  prompt_chars: number;
  /** Characters each input added. `instructions_and_framing` is the rest: the skill text and the headings. */
  sections: Record<string, number>;
  largest_section: string;
  component: { props: number; slots: number; longest_prop_type: { name: string; chars: number } | null };
  source: { main_chars: number; sibling_files: number; sibling_chars: number; truncated_siblings: number };
  /** How many components and tokens the target space has, or null when it was not looked up. */
  space: { components: number; tokens: number } | null;
}

/** One agent call for one component: how it ended, and the agent's own token counts when it reported them. */
export interface AgentAttemptSummary {
  attempt: number;
  exit_code: number;
  timed_out: boolean;
  stdout_chars: number;
  stderr_chars: number;
  usage?: Record<string, number>;
  trace?: AgentRunTrace;
}

export type ContextProbe = AgentContextBudget | { error: string };

export interface ComponentDiagnostics {
  prompt: GeneratePromptSizes;
  attempts: AgentAttemptSummary[];
  context_probe?: ContextProbe;
}

export interface GeneratedComponentResult {
  componentName: string;
  classified: number;
  excluded: number;
  slots: number;
  warnings: string[];
  failed: boolean;
  failureKind?: 'preflight';
  reviewRequired?: boolean;
  error?: string;
  cached: boolean;
  renamedSlotsCount: number;
  /** Set when the agent was started for this component, so a result that came from the cache has none. */
  diagnostics?: ComponentDiagnostics;
}

export interface RunGenerateComponentsSessionRequest {
  sessionId: string;

  acceptedNames: readonly string[];

  agent: string;

  agentModel?: string;

  promptOverrides: string[];

  tokensInline?: string;

  tokenMapInline?: string;

  noCache: boolean;
  verbose?: boolean;
  skillPath?: string;

  existingEntitiesPath?: string | null;

  existingContentfulEntities?: ExistingContentfulEntities | null;

  precomputedCachedNames?: ReadonlySet<string>;

  onProgress?: (event: GenerateComponentsProgress) => void;
}

export interface RunGenerateComponentsSessionResponse {
  sessionId: string;

  results: GeneratedComponentResult[];

  allOk: boolean;

  renamedSlotsCount: number;

  duplicateNames: Array<{ name: string; sources: string[] }>;

  droppedAllowedComponents: Array<{ componentName: string; slotName: string; allowedComponent: string }>;

  emptySession: boolean;
}
