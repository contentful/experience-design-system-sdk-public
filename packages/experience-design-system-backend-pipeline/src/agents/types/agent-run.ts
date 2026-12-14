import type { AgentName } from './agent-name.js';

export interface AgentConversation {
  agent: AgentName;
  id: string;
}

export interface AgentRuntimeMeasurements {
  transport: 'local-cli';
  agent: AgentName;
  model?: string;
  invocationElapsedMs: number;
  launchAfterMs?: number;
  startupMs?: number;
  firstOutputMs?: number;
  firstStdoutMs?: number;
  firstEventMs?: number;
  processElapsedMs?: number;
}

export interface AgentNativeUsage {
  source: 'codex.turn.completed.usage' | 'claude.result.usage' | 'opencode.step_finish.part.tokens';
  scope: 'turn' | 'invocation' | 'step';
  counters: Record<string, number>;
}

export interface AgentContextBudget {
  model?: string;
  total: number;
  occupied: number;
  reserved: number;
  deferred: number;
  free: number;
  categories: Record<string, number>;
  mcp_servers: Array<{ name: string; tokens: number }>;
  memory_files: Array<{ type: string; tokens: number }>;
}

export interface AgentRunTrace {
  cli_version?: string;
  model?: string;
  tools?: number;
  mcp_tools?: number;
  mcp_servers?: Array<{ name: string; status: string }>;
  plugins?: string[];
  skills?: number;
  memory_files?: number;
  requests: Array<{ input_tokens: number; output_tokens: number }>;
  peak_input_tokens: number;
  tool_calls: Array<{ name: string; input_chars: number; result_chars?: number }>;
  context_window?: number;
  max_output_tokens?: number;
  turns?: number;
  result?: { subtype: string; is_error: boolean; message?: string };
  errors?: string[];
  context?: AgentContextBudget;
}

export interface AgentRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  conversation?: AgentConversation;
  measurements?: AgentRuntimeMeasurements;
  nativeUsage?: AgentNativeUsage;
  trace?: AgentRunTrace;
}

export type AgentDebugEvent = (name: string, payload?: Record<string, unknown>) => void;

export type AgentAuthStatus = 'ok' | 'unauthenticated' | 'not-found';
