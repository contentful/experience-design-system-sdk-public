import type { AgentName } from '../types/agent-name.js';
import { buildClaudeArgs } from './build-args/build-claude-args.js';
import { buildCodexArgs } from './build-args/build-codex-args.js';
import { buildCopilotArgs } from './build-args/build-copilot-args.js';
import { buildCursorArgs } from './build-args/build-cursor-args.js';
import { buildOpencodeArgs } from './build-args/build-opencode-args.js';
import { resolveAgentModel } from './resolution/resolve-agent-model.js';

/**
 * Build the argv for a given agent CLI, including the model flag and any
 * Bedrock-provider overrides. When `promptViaStdin` is true the prompt is
 * omitted from argv (callers deliver it on stdin to avoid ARG_MAX overflow).
 */
export function buildArgs(
  agent: AgentName,
  prompt: string,
  model?: string,
  promptViaStdin = false,
  bedrock = false,
  conversation?: { id?: string; newSession?: boolean },
  readableDirectories: readonly string[] = [],
  tools?: readonly string[],
  strictMcpConfig = false,
  grant?: readonly string[],
): string[] {
  const resolvedModel = resolveAgentModel(agent, model, bedrock);
  const modelArg = resolvedModel ? ['--model', resolvedModel] : [];
  const promptArg = promptViaStdin ? [] : [prompt];

  switch (agent) {
    case 'claude':
      return buildClaudeArgs(modelArg, promptArg, conversation, readableDirectories, tools, strictMcpConfig, grant);
    case 'codex':
      return buildCodexArgs(modelArg, promptArg, bedrock, conversation);
    case 'opencode':
      return buildOpencodeArgs(modelArg, promptArg, conversation);
    case 'cursor':
      return buildCursorArgs(modelArg, promptArg, conversation);
    case 'copilot':
      return buildCopilotArgs(model, promptArg, conversation, grant);
  }
}
