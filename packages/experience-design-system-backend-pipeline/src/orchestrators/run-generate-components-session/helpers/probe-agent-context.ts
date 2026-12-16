import type { AgentName } from '../../../agents/types/agent-name.js';
import type { AgentConversation, AgentRunResult } from '../../../agents/types/agent-run.js';
import type { AgentInvoker, InvokeAgentOptions } from '../../../agents/types/invoker.js';
import type { ContextProbe } from '../types.js';

const PROBE_TIMEOUT_MS = 30_000;
const COMPACT_TIMEOUT_MS = 180_000;
export const CONTINUE_PROMPT =
  'Continue the task where you left off. Finish with the complete set of generation tool calls for the component, as the task asked.';
const CONTEXT_OVERFLOW = /prompt is too long|context (window|length)/i;

export function isContextOverflow(agent: AgentName, result: AgentRunResult): boolean {
  return agent === 'claude' && CONTEXT_OVERFLOW.test(`${result.stderr}\n${result.trace?.result?.message ?? ''}`);
}

export async function probeAgentContext(
  invoker: Pick<AgentInvoker, 'invoke'>,
  options: {
    agent: AgentName;
    model: string | undefined;
    readableDirectories?: readonly string[];
    tools?: readonly string[];
    strictMcpConfig?: boolean;
    env?: Readonly<Record<string, string>>;
    purpose?: string;
  },
): Promise<ContextProbe> {
  try {
    const result = await invoker.invoke({ ...options, prompt: '/context', timeoutMs: PROBE_TIMEOUT_MS });
    if (result.trace?.context) return result.trace.context;
    return { error: `no context breakdown (exit ${result.exitCode}${result.timedOut ? ', timed out' : ''})` };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export async function compactAndContinue(
  invoke: (options: Omit<InvokeAgentOptions, 'onOutput'>) => Promise<AgentRunResult>,
  {
    subject,
    ...options
  }: Omit<InvokeAgentOptions, 'onOutput' | 'prompt' | 'conversation'> & {
    conversation: AgentConversation;
    subject: string;
  },
): Promise<AgentRunResult> {
  await invoke({ ...options, prompt: '/compact', timeoutMs: COMPACT_TIMEOUT_MS, purpose: `compact ${subject}` });
  return invoke({ ...options, prompt: CONTINUE_PROMPT, purpose: `continue ${subject} after compact` });
}
