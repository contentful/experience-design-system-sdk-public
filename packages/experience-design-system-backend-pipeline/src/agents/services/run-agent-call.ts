import type { AgentRunResult } from '../types/agent-run.js';

export type AgentReplyCheck<V> = { ok: true; value: V } | { ok: false; feedback: string };

export interface AgentCallAttempt {
  attempt: number;
  prompt: string;
  result: AgentRunResult;
  durationMs: number;
}

interface AgentCallRecord {
  subjectId: string;
  attempts: AgentCallAttempt[];
  last: AgentCallAttempt;
}

export type AgentCallOutcome<V> = AgentCallRecord &
  (
    | { status: 'accepted'; value: V }
    | { status: 'timed-out' }
    | { status: 'failed' }
    | { status: 'rejected'; feedback: string }
  );

export interface RunAgentCallOptions<P, V> {
  subjectId: string;
  prompt: string;
  maxAttempts: number;
  invoke: (prompt: string, attempt: number) => Promise<AgentRunResult>;
  parse: (stdout: string) => P;
  validate: (parsed: P) => AgentReplyCheck<V>;
  retryPrompt?: (feedback: string) => string;
  retryBackoffMs?: number;
  onRejected?: (feedback: string, attempt: number) => void;
}

export function acceptReply<P>(parsed: P): AgentReplyCheck<P> {
  return { ok: true, value: parsed };
}

export async function runAgentCall<P, V>(options: RunAgentCallOptions<P, V>): Promise<AgentCallOutcome<V>> {
  const { subjectId, maxAttempts, invoke, parse, validate, retryPrompt, retryBackoffMs = 0, onRejected } = options;
  const attempts: AgentCallAttempt[] = [];
  let prompt = options.prompt;

  for (let attempt = 1; ; attempt++) {
    const startedAt = Date.now();
    const result = await invoke(prompt, attempt);
    const last: AgentCallAttempt = { attempt, prompt, result, durationMs: Date.now() - startedAt };
    attempts.push(last);
    const record: AgentCallRecord = { subjectId, attempts, last };

    if (result.timedOut) return { ...record, status: 'timed-out' };

    if (result.exitCode !== 0) {
      if (attempt >= maxAttempts) return { ...record, status: 'failed' };
      if (retryBackoffMs > 0) await new Promise((resolve) => setTimeout(resolve, retryBackoffMs));
      continue;
    }

    const check = validate(parse(result.stdout));
    if (check.ok) return { ...record, status: 'accepted', value: check.value };
    onRejected?.(check.feedback, attempt);
    if (attempt >= maxAttempts) return { ...record, status: 'rejected', feedback: check.feedback };
    if (retryPrompt) prompt = retryPrompt(check.feedback);
  }
}
