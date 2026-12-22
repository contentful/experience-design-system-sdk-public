import type { RawComponentDefinition } from '../../../extraction/src/types/component.js';
import type { AgentName } from '../../../../agents/index.js';

export interface ComponentSelection {
  name: string;
  component_id: string;
  decision: 'accepted' | 'rejected';
  reason: string | null;
}

export interface SelectionServiceResult {
  selections: ComponentSelection[];
  warnings: string[];
}

export interface RunSelectionServiceOptions {
  components: RawComponentDefinition[];
  agent: AgentName;
  model?: string;
  promptText?: string;
  promptPath?: string;
  onWarning?: (message: string) => void;
}

export interface SelectComponentsEndpointRequest extends Omit<RunSelectionServiceOptions, 'agent'> {
  agent?: string;
}

export type SelectComponentsEndpointResponse = SelectionServiceResult;
