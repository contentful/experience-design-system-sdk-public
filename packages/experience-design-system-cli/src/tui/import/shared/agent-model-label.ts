import { resolveAgentModel, type AgentName } from '@contentful/experience-design-system-backend-pipeline';

/**
 * The model an agent ran with, for a debug log. "Default model" alone says nothing: the default differs by agent, and an
 * `EDS_AGENT_MODEL_<AGENT>` variable can change it, so the log names the one that was actually used.
 */
export function resolvedAgentModel(agent: string, explicit: string | undefined): string {
  return resolveAgentModel(agent as AgentName, explicit) ?? '';
}

export function agentModelLabel(agent: string, explicit: string | undefined): string {
  if (explicit) return `model ${explicit}`;
  const resolved = resolvedAgentModel(agent, undefined);
  return resolved ? `default model: ${resolved}` : 'default model';
}
