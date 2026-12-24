import type { AgentRunResult } from '../types/agent-run.js';
import type { Skill } from '../types/prompts.js';

export type AgentReplyCheck<V> = { ok: true; value: V } | { ok: false; feedback: string };

export interface AgentCallAttempt {
  attempt: number;
  prompt: string;
  result: AgentRunResult;
  durationMs: number;
}

interface AgentCallEnvScope {
  sessionId: string;
  agent: Skill;
  dbPath: string;
}

export type AgentAttemptStatus = 'accepted' | 'rejected' | 'failed' | 'timed-out';

export interface AgentCallReply extends AgentCallAttempt {
  subjectId: string;
  callPrompt: string;
  status: AgentAttemptStatus;
  reused?: boolean;
}

export interface AgentReplyReuse {
  find(subjectId: string, prompt: string): string | undefined;
  keep(reply: AgentCallReply): void;
}

interface AgentCallRecord {
  subjectId: string;
  last: AgentCallAttempt;
}

export type AgentCallOutcome<V> = AgentCallRecord &
  (
    | { status: 'accepted'; value: V; reused: boolean }
    | { status: 'timed-out' }
    | { status: 'failed' }
    | { status: 'rejected'; feedback: string }
  );

export interface RunAgentCallOptions<P, V> {
  subjectId: string;
  prompt: string;
  maxAttempts: number;
  invoke: (
    prompt: string,
    attempt: number,
    env: Readonly<Record<string, string>> | undefined,
  ) => Promise<AgentRunResult>;
  parse: (stdout: string) => P;
  validate: (parsed: P) => AgentReplyCheck<V>;
  retryPrompt?: (feedback: string) => string;
  retryBackoffMs?: number;
  onRejected?: (feedback: string, attempt: number) => void;
  record?: (reply: AgentCallReply) => void;
  reuse?: AgentReplyReuse;
  callEnv?: AgentCallEnvScope;
}

export function agentCallId(agent: Skill, subjectId: string, attempt: number): string {
  return `${agent}:${subjectId}:${attempt}`;
}

function agentCallEnv(scope: AgentCallEnvScope, subjectId: string, attempt: number): Record<string, string> {
  return {
    EDS_SESSION_ID: scope.sessionId,
    EDS_PIPELINE_DB_PATH: scope.dbPath,
    EDS_AGENT_CALL_ID: agentCallId(scope.agent, subjectId, attempt),
  };
}

export function acceptReply<P>(parsed: P): AgentReplyCheck<P> {
  return { ok: true, value: parsed };
}

export async function runAgentCall<P, V>(options: RunAgentCallOptions<P, V>): Promise<AgentCallOutcome<V>> {
  const {
    subjectId,
    maxAttempts,
    invoke,
    parse,
    validate,
    retryPrompt,
    retryBackoffMs = 0,
    onRejected,
    record,
    reuse,
    callEnv,
  } = options;
  let prompt = options.prompt;

  const stored = reuse && reuseStoredReply(options);
  if (stored) return stored;

  for (let attempt = 1; ; attempt++) {
    const startedAt = Date.now();
    const result = await invoke(prompt, attempt, callEnv && agentCallEnv(callEnv, subjectId, attempt));
    const last: AgentCallAttempt = { attempt, prompt, result, durationMs: Date.now() - startedAt };
    const call: AgentCallRecord = { subjectId, last };
    const settle = (status: AgentAttemptStatus) => record?.({ ...last, subjectId, callPrompt: options.prompt, status });

    if (result.timedOut) {
      settle('timed-out');
      return { ...call, status: 'timed-out' };
    }

    if (result.exitCode !== 0) {
      settle('failed');
      if (attempt >= maxAttempts) return { ...call, status: 'failed' };
      if (retryBackoffMs > 0) await new Promise((resolve) => setTimeout(resolve, retryBackoffMs));
      continue;
    }

    let check: AgentReplyCheck<V>;
    try {
      check = validate(parse(result.stdout));
    } catch (error) {
      settle('failed');
      throw error;
    }
    settle(check.ok ? 'accepted' : 'rejected');
    if (check.ok) {
      if (attempt === 1) reuse?.keep({ ...last, subjectId, callPrompt: options.prompt, status: 'accepted' });
      return { ...call, status: 'accepted', value: check.value, reused: false };
    }
    onRejected?.(check.feedback, attempt);
    if (attempt >= maxAttempts) return { ...call, status: 'rejected', feedback: check.feedback };
    if (retryPrompt) prompt = retryPrompt(check.feedback);
  }
}

function reuseStoredReply<P, V>(options: RunAgentCallOptions<P, V>): AgentCallOutcome<V> | undefined {
  const { subjectId, prompt, parse, validate, record, reuse } = options;
  const startedAt = Date.now();
  const stdout = reuse?.find(subjectId, prompt);
  if (stdout === undefined) return undefined;
  let check: AgentReplyCheck<V>;
  try {
    check = validate(parse(stdout));
  } catch {
    return undefined;
  }
  if (!check.ok) return undefined;
  const last: AgentCallAttempt = {
    attempt: 1,
    prompt,
    result: { exitCode: 0, stdout, stderr: '', timedOut: false },
    durationMs: Date.now() - startedAt,
  };
  record?.({ ...last, subjectId, callPrompt: prompt, status: 'accepted', reused: true });
  return { subjectId, last, status: 'accepted', value: check.value, reused: true };
}

export interface AgentCallId {
  agent: string;
  subjectId: string;
  attempt: number;
}

export function parseAgentCallId(callId: string): AgentCallId | undefined {
  const match = /^([^:]+):(.+):([1-9]\d*)$/.exec(callId);
  return match ? { agent: match[1]!, subjectId: match[2]!, attempt: Number(match[3]) } : undefined;
}
