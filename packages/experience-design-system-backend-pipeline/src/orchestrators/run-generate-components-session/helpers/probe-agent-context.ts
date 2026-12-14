import type { AgentName } from '../../../agents/types/agent-name.js';
import type { AgentRunResult } from '../../../agents/types/agent-run.js';
import type { AgentInvoker } from '../../../agents/types/invoker.js';
import type { ContextProbe } from '../types.js';

const PROBE_TIMEOUT_MS = 30_000;
const CONTEXT_OVERFLOW = /prompt is too long|context (window|length)/i;

export function isContextOverflow(agent: AgentName, result: AgentRunResult): boolean {
  return agent === 'claude' && CONTEXT_OVERFLOW.test(`${result.stderr}\n${result.trace?.result?.message ?? ''}`);
}

export async function probeAgentContext(
  invoker: Pick<AgentInvoker, 'invoke'>,
  options: { agent: AgentName; model: string | undefined; readableDirectories?: readonly string[] },
): Promise<ContextProbe> {
  try {
    const result = await invoker.invoke({ ...options, prompt: '/context', timeoutMs: PROBE_TIMEOUT_MS });
    if (result.trace?.context) return result.trace.context;
    return { error: `no context breakdown (exit ${result.exitCode}${result.timedOut ? ', timed out' : ''})` };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
