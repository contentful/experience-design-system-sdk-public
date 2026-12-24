import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acceptReply,
  parseAgentCallId,
  runAgentCall,
  type AgentCallReply,
  type AgentReplyCheck,
} from '../../src/agents/services/run-agent-call.js';
import type { AgentRunResult } from '../../src/agents/types/agent-run.js';

const reply = (stdout: string, overrides: Partial<AgentRunResult> = {}): AgentRunResult => ({
  exitCode: 0,
  stdout,
  stderr: '',
  timedOut: false,
  ...overrides,
});

const scripted = (...results: AgentRunResult[]) => {
  const prompts: string[] = [];
  const invoke = vi.fn(async (prompt: string, ..._context: unknown[]) => {
    prompts.push(prompt);
    const next = results.shift();
    if (!next) throw new Error('no scripted reply left');
    return next;
  });
  return { invoke, prompts };
};

const lines = (stdout: string): string[] => stdout.split('\n').filter(Boolean);
const requireDone = (parsed: string[]): AgentReplyCheck<number> =>
  parsed.includes('done') ? { ok: true, value: parsed.length } : { ok: false, feedback: 'Finish with done.' };

describe('runAgentCall', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the validated value of a first-try reply with its attempt and timing', async () => {
    const agent = scripted(reply('a\ndone'));

    const outcome = await runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 2,
      invoke: agent.invoke,
      parse: lines,
      validate: requireDone,
    });

    expect(outcome.status).toBe('accepted');
    expect(outcome.status === 'accepted' && outcome.value).toBe(2);
    expect(outcome.subjectId).toBe('c1');
    expect(outcome.last).toMatchObject({ attempt: 1, prompt: 'task', result: { stdout: 'a\ndone' } });
    expect(outcome.last.durationMs).toBeGreaterThanOrEqual(0);
    expect(agent.invoke).toHaveBeenCalledWith('task', 1, undefined);
  });

  it('gives each attempt the session, database and an agent call id matching its stored attempt', async () => {
    const agent = scripted(reply('a'), reply('done'));

    await runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 2,
      callEnv: { sessionId: 's1', agent: 'components', dbPath: '/project/.contentful/pipeline.db' },
      invoke: agent.invoke,
      parse: lines,
      validate: requireDone,
    });

    expect(agent.invoke.mock.calls.map((call) => call[2])).toEqual([
      {
        EDS_SESSION_ID: 's1',
        EDS_PIPELINE_DB_PATH: '/project/.contentful/pipeline.db',
        EDS_AGENT_CALL_ID: 'components:c1:1',
      },
      {
        EDS_SESSION_ID: 's1',
        EDS_PIPELINE_DB_PATH: '/project/.contentful/pipeline.db',
        EDS_AGENT_CALL_ID: 'components:c1:2',
      },
    ]);
  });

  it('passes the parsed reply through unchanged with acceptReply', async () => {
    const agent = scripted(reply('x\ny'));

    const outcome = await runAgentCall({
      subjectId: 'selection',
      prompt: 'task',
      maxAttempts: 1,
      invoke: agent.invoke,
      parse: lines,
      validate: acceptReply,
    });

    expect(outcome.status === 'accepted' && outcome.value).toEqual(['x', 'y']);
  });

  it('retries a reply the parser could not use, with the feedback in the next prompt and no backoff', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const agent = scripted(reply('not json'), reply('{"tool":"done"}'));
    const parseJsonLines = (stdout: string) => {
      const invalid: string[] = [];
      const calls = lines(stdout).flatMap((line) => {
        try {
          return [JSON.parse(line) as { tool: string }];
        } catch {
          invalid.push(`Invalid line: ${line}`);
          return [];
        }
      });
      return { calls, invalid };
    };
    const rejected: Array<[string, number]> = [];

    const outcome = await runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 2,
      retryBackoffMs: 5_000,
      invoke: agent.invoke,
      parse: parseJsonLines,
      validate: ({ calls, invalid }): AgentReplyCheck<number> =>
        invalid.length > 0 ? { ok: false, feedback: invalid.join('\n') } : { ok: true, value: calls.length },
      retryPrompt: (feedback) => `task\n\n${feedback}\nTry again.`,
      onRejected: (feedback, attempt) => rejected.push([feedback, attempt]),
    });

    expect(outcome.status === 'accepted' && outcome.value).toBe(1);
    expect(agent.prompts).toEqual(['task', 'task\n\nInvalid line: not json\nTry again.']);
    expect(rejected).toEqual([['Invalid line: not json', 1]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries a reply that fails validation and accepts the corrected one', async () => {
    const agent = scripted(reply('a'), reply('a\ndone'));
    const replies: AgentCallReply[] = [];

    const outcome = await runAgentCall({
      subjectId: 'tokens',
      prompt: 'task',
      maxAttempts: 2,
      invoke: agent.invoke,
      parse: lines,
      validate: requireDone,
      retryPrompt: (feedback) => `task\n${feedback}`,
      record: (recorded) => replies.push(recorded),
    });

    expect(outcome.status).toBe('accepted');
    expect(
      replies.map(({ attempt, prompt, callPrompt, status, subjectId, result }) => ({
        attempt,
        prompt,
        callPrompt,
        status,
        subjectId,
        stdout: result.stdout,
      })),
    ).toEqual([
      { attempt: 1, prompt: 'task', callPrompt: 'task', status: 'rejected', subjectId: 'tokens', stdout: 'a' },
      {
        attempt: 2,
        prompt: 'task\nFinish with done.',
        callPrompt: 'task',
        status: 'accepted',
        subjectId: 'tokens',
        stdout: 'a\ndone',
      },
    ]);
  });

  it('returns the last feedback once every attempt is rejected', async () => {
    const agent = scripted(reply('a'), reply('b'));
    const onRejected = vi.fn();

    const outcome = await runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 2,
      invoke: agent.invoke,
      parse: lines,
      validate: requireDone,
      onRejected,
    });

    expect(outcome.status).toBe('rejected');
    expect(outcome.status === 'rejected' && outcome.feedback).toBe('Finish with done.');
    expect(outcome.last).toMatchObject({ attempt: 2, prompt: 'task', result: { stdout: 'b' } });
    expect(onRejected).toHaveBeenCalledTimes(2);
  });

  it('waits the backoff after a failed exit, then reruns the same prompt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const agent = scripted(reply('', { exitCode: 1 }), reply('done'));

    const pending = runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 2,
      retryBackoffMs: 5_000,
      invoke: agent.invoke,
      parse: lines,
      validate: requireDone,
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(agent.invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await pending;

    expect(outcome.status).toBe('accepted');
    expect(agent.prompts).toEqual(['task', 'task']);
  });

  it('returns failed with the last reply once every attempt exits non-zero', async () => {
    const agent = scripted(reply('', { exitCode: 1 }), reply('', { exitCode: 2, stderr: 'boom' }));
    const record = vi.fn();

    const outcome = await runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 2,
      invoke: agent.invoke,
      parse: lines,
      validate: requireDone,
      record,
    });

    expect(outcome.status).toBe('failed');
    expect(outcome.last.result).toMatchObject({ exitCode: 2, stderr: 'boom' });
    expect(record.mock.calls.map(([recorded]) => [recorded.attempt, recorded.status])).toEqual([
      [1, 'failed'],
      [2, 'failed'],
    ]);
  });

  it('stops at a timeout without retrying or parsing', async () => {
    const agent = scripted(reply('done', { timedOut: true }), reply('done'));
    const parse = vi.fn(lines);
    const record = vi.fn();

    const outcome = await runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 2,
      invoke: agent.invoke,
      parse,
      validate: requireDone,
      record,
    });

    expect(outcome.status).toBe('timed-out');
    expect(record.mock.calls.map(([recorded]) => recorded.status)).toEqual(['timed-out']);
    expect(agent.invoke).toHaveBeenCalledTimes(1);
    expect(parse).not.toHaveBeenCalled();
  });

  it('runs a single attempt when maxAttempts is 1', async () => {
    const agent = scripted(reply('', { exitCode: 1 }), reply('done'));

    const outcome = await runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 1,
      retryBackoffMs: 5_000,
      invoke: agent.invoke,
      parse: lines,
      validate: requireDone,
    });

    expect(outcome.status).toBe('failed');
    expect(agent.invoke).toHaveBeenCalledTimes(1);
  });

  it('records a reply whose validation throws as failed, then rethrows the same error', async () => {
    const broken = new Error('constraint failed');
    const record = vi.fn();

    await expect(
      runAgentCall({
        subjectId: 'c1',
        prompt: 'task',
        maxAttempts: 2,
        invoke: async () => reply('calls'),
        parse: lines,
        validate: () => {
          throw broken;
        },
        record,
      }),
    ).rejects.toBe(broken);

    expect(record.mock.calls.map(([recorded]) => [recorded.attempt, recorded.status, recorded.result.stdout])).toEqual([
      [1, 'failed', 'calls'],
    ]);
  });

  it('lets an invoke or validate error propagate unchanged', async () => {
    const broken = new Error('database is locked');

    await expect(
      runAgentCall({
        subjectId: 'c1',
        prompt: 'task',
        maxAttempts: 2,
        invoke: async () => reply('done'),
        parse: lines,
        validate: () => {
          throw broken;
        },
      }),
    ).rejects.toBe(broken);
    await expect(
      runAgentCall({
        subjectId: 'c1',
        prompt: 'task',
        maxAttempts: 2,
        invoke: async () => {
          throw broken;
        },
        parse: lines,
        validate: requireDone,
      }),
    ).rejects.toBe(broken);
  });

  it('returns a stored reply that passes validation without invoking, and records it as reused', async () => {
    const agent = scripted();
    const record = vi.fn();
    const keep = vi.fn();
    const find = vi.fn(() => 'a\ndone');

    const outcome = await runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 2,
      invoke: agent.invoke,
      parse: lines,
      validate: requireDone,
      record,
      reuse: { find, keep },
    });

    expect(outcome).toMatchObject({ status: 'accepted', value: 2, reused: true });
    expect(find).toHaveBeenCalledWith('c1', 'task');
    expect(agent.invoke).not.toHaveBeenCalled();
    expect(keep).not.toHaveBeenCalled();
    expect(
      record.mock.calls.map(([recorded]) => [
        recorded.attempt,
        recorded.status,
        recorded.reused,
        recorded.result.stdout,
      ]),
    ).toEqual([[1, 'accepted', true, 'a\ndone']]);
  });

  it('asks the agent when the stored reply fails validation, without reporting it as rejected', async () => {
    const agent = scripted(reply('b\ndone'));
    const onRejected = vi.fn();
    const keep = vi.fn();

    const outcome = await runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 1,
      invoke: agent.invoke,
      parse: lines,
      validate: requireDone,
      onRejected,
      reuse: { find: () => 'stale', keep },
    });

    expect(outcome).toMatchObject({ status: 'accepted', value: 2, reused: false });
    expect(agent.prompts).toEqual(['task']);
    expect(onRejected).not.toHaveBeenCalled();
    expect(keep.mock.calls.map(([kept]) => [kept.status, kept.result.stdout])).toEqual([['accepted', 'b\ndone']]);
  });

  it('offers only a reply accepted on the first attempt to keep', async () => {
    const agent = scripted(reply('draft'), reply('done'));
    const keep = vi.fn();

    await runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 2,
      invoke: agent.invoke,
      parse: lines,
      validate: requireDone,
      retryPrompt: (feedback) => `task\n${feedback}`,
      reuse: { find: () => undefined, keep },
    });

    expect(keep).not.toHaveBeenCalled();

    const fresh = scripted(reply('done'));
    await runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 2,
      invoke: fresh.invoke,
      parse: lines,
      validate: requireDone,
      reuse: { find: () => undefined, keep },
    });
    expect(keep.mock.calls.map(([kept]) => [kept.attempt, kept.status, kept.callPrompt])).toEqual([
      [1, 'accepted', 'task'],
    ]);
  });

  it('treats a stored reply whose parse or validate throws as stale and asks the agent', async () => {
    const agent = scripted(reply('done'));
    const record = vi.fn();
    let checks = 0;

    const outcome = await runAgentCall({
      subjectId: 'c1',
      prompt: 'task',
      maxAttempts: 1,
      invoke: agent.invoke,
      parse: lines,
      validate: (parsed) => {
        if (checks++ === 0) throw new Error('component was not found');
        return requireDone(parsed);
      },
      record,
      reuse: { find: () => 'stored\ndone', keep: () => {} },
    });

    expect(outcome).toMatchObject({ status: 'accepted', reused: false });
    expect(agent.invoke).toHaveBeenCalledTimes(1);
    expect(record.mock.calls.map(([recorded]) => [recorded.status, recorded.reused])).toEqual([
      ['accepted', undefined],
    ]);
  });
});

describe('parseAgentCallId', () => {
  it('splits agent, subject and attempt, keeping colons inside the subject', () => {
    expect(parseAgentCallId('components:abc:2')).toEqual({ agent: 'components', subjectId: 'abc', attempt: 2 });
    expect(parseAgentCallId('components:remote:btn:1')).toMatchObject({ subjectId: 'remote:btn', attempt: 1 });
    for (const bad of [
      '',
      'components',
      'components:abc',
      'components::1',
      ':abc:1',
      'components:abc:0',
      'components:abc:x',
    ])
      expect(parseAgentCallId(bad)).toBeUndefined();
  });
});
