import type { AgentName } from '../types/agent-name.js';
import type { AgentRunResult } from '../types/agent-run.js';

export interface AgentDispatchContext {
  purpose?: string;
  agent: AgentName;
  model?: string;
  exit_code: number;
  timed_out: boolean;
  duration_ms?: number;
  requests: number;
  input_tokens: number[];
  peak_input_tokens?: number;
  last_input_tokens?: number;
  context_window?: number;
  turns?: number;
  ended?: string;
}

export type AgentDispatchListener = (dispatch: AgentDispatchContext) => void;

const listeners = new Set<AgentDispatchListener>();

export function onAgentDispatch(listener: AgentDispatchListener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function readAgentDispatchContext(
  agent: AgentName,
  requestedModel: string | undefined,
  result: AgentRunResult,
  purpose?: string,
): AgentDispatchContext {
  const { trace } = result;
  const inputTokens = trace?.requests.map((request) => request.input_tokens) ?? [];
  const model = trace?.model ?? requestedModel;
  return {
    ...(purpose ? { purpose } : {}),
    agent,
    ...(model ? { model } : {}),
    exit_code: result.exitCode,
    timed_out: result.timedOut,
    ...(result.measurements ? { duration_ms: result.measurements.invocationElapsedMs } : {}),
    requests: inputTokens.length,
    input_tokens: inputTokens,
    ...(inputTokens.length > 0
      ? { peak_input_tokens: Math.max(...inputTokens), last_input_tokens: inputTokens.at(-1) }
      : {}),
    ...(trace?.context_window !== undefined ? { context_window: trace.context_window } : {}),
    ...(trace?.turns !== undefined ? { turns: trace.turns } : {}),
    ...(trace?.result
      ? { ended: trace.result.is_error ? `error (${trace.result.subtype})` : trace.result.subtype }
      : {}),
  };
}

export function reportAgentDispatch(dispatch: AgentDispatchContext): void {
  for (const listener of listeners) {
    try {
      listener(dispatch);
    } catch {
      continue;
    }
  }
}
