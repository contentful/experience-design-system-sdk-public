import type { AgentContextBudget, AgentConversation, AgentRunTrace } from '../../agents/types/agent-run.js';
import type { AgentReplyStoreLocation } from '../../persistence/src/agent-replies/agent-reply-store.js';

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
      kind: 'component:completed';
      index: number;
      total: number;
      name: string;
      classified: number;
      excluded: number;
      slots: number;
      warnings: string[];
      reused: boolean;
    }
  | {
      kind: 'component:failed';
      index: number;
      total: number;
      name: string;
      error: string;
    }
  | {
      kind: 'component:waiting';
      index: number;
      total: number;
      name: string;
      childId: string;
      state: 'suspended' | 'resumed' | 'cycle' | 'limit';
    }
  | {
      kind: 'component:forward-mismatch';
      name: string;
      state: 'rerun' | 'warning';
      message: string;
    }
  | { kind: 'component:review-cleared'; name: string }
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
  renamedSlotsCount: number;
  diagnostics?: ComponentDiagnostics;
  conversation?: AgentConversation;
}

export interface RunGenerateComponentsSessionRequest {
  sessionId: string;

  acceptedIds: readonly string[];

  agent: string;

  agentModel?: string;

  promptOverrides: string[];

  tokensInline?: string;

  tokenMapInline?: string;

  verbose?: boolean;
  skillPath?: string;

  agentReplies?: AgentReplyStoreLocation;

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
