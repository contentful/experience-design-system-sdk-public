import type { GenerationHandoff } from '@contentful/experience-design-system-types/handoff';
import type { ComponentDiagnostics, GenerateComponentsProgress } from '../run-generate-components-session/types.js';
import type { AgentReplyStoreLocation } from '../../persistence/src/agent-replies/agent-reply-store.js';

export interface ImportGenerationInput {
  /** The extraction session the scope was decided on. */
  sessionId: string;
  decisions: { accepted: string[]; rejected: string[] };
  tokensPath: string;
  /** The token session extraction recorded, or null when an existing tokens.json was reused. */
  tokenSessionId: string | null;
  existingEntitiesPath: string | null;
  agent: string;
  agentModel?: string;
  promptOverrides: string[];
  /** A custom prompt for `generate components`, saved in the config. Passed to the command as it is. */
  generatePromptPath?: string;
  componentsSkillPath?: string;
  mapTokensSkillPath?: string;
  agentReplies?: AgentReplyStoreLocation;
  spaceInventoryRoot?: string;
}

export type ImportGenerationProgress =
  | { kind: 'components'; event: GenerateComponentsProgress }
  | { kind: 'map-tokens'; eligible: boolean; state: 'idle' | 'running' | 'complete' };

export type ImportGenerationStepName = 'save decisions' | 'generate components' | 'map tokens' | `${string} auth check`;

export type ImportGenerationResult =
  | { ok: true; generation: GenerationHandoff }
  | {
      ok: false;
      step: ImportGenerationStepName;
      message: string;
      authStatus?: 'not-found' | 'unauthenticated';
      /**
       * When components failed in the agent: how many, and for the first few, what went into the prompt and how each call
       * ended. Sizes and counts only, so they are safe in a debug log.
       */
      failedComponents?: number;
      componentDiagnostics?: Array<{ component: string } & ComponentDiagnostics>;
    };
