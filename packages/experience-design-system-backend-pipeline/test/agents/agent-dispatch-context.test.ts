import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgent } from '../../src/agents/services/run-agent.js';
import { onAgentDispatch, type AgentDispatchContext } from '../../src/agents/helpers/agent-dispatch-context.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

const lines = (...events: unknown[]): string => events.map((event) => JSON.stringify(event)).join('\n');

const claudeStream = lines(
  { type: 'system', subtype: 'init', session_id: '11111111-1111-4111-8111-111111111111', model: 'claude-sonnet-5-5' },
  {
    type: 'assistant',
    message: {
      id: 'msg_1',
      usage: { input_tokens: 20, cache_read_input_tokens: 6_000, cache_creation_input_tokens: 100, output_tokens: 50 },
      content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/private/space-tokens.jsonl' } }],
    },
  },
  { type: 'user', message: { content: [{ type: 'tool_result', content: 'private tool output' }] } },
  {
    type: 'assistant',
    message: {
      id: 'msg_2',
      usage: { input_tokens: 5, cache_read_input_tokens: 48_000, output_tokens: 300 },
      content: [{ type: 'text', text: 'private answer' }],
    },
  },
  {
    type: 'assistant',
    message: {
      id: 'msg_3',
      usage: { input_tokens: 5, cache_read_input_tokens: 30_000, output_tokens: 10 },
      content: [{ type: 'text', text: 'private answer' }],
    },
  },
  {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 3,
    session_id: '11111111-1111-4111-8111-111111111111',
    result: 'private answer',
    modelUsage: { 'claude-sonnet-5-5': { contextWindow: 200_000 } },
  },
);

describe('agent dispatch context', () => {
  let stdout = '';
  let exitCode = 0;
  const dispatches: AgentDispatchContext[] = [];
  let stop: () => void = () => {};

  beforeEach(() => {
    vi.stubEnv('EDS_BEDROCK', '0');
    vi.stubEnv('EDS_IMPORT_PROFILE_DIR', '');
    vi.stubEnv('EDS_IMPORT_EXPERIMENTAL', '0');
    dispatches.length = 0;
    stdout = claudeStream;
    exitCode = 0;
    stop = onAgentDispatch((dispatch) => dispatches.push(dispatch));
    vi.mocked(spawn)
      .mockReset()
      .mockImplementation(() => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: vi.fn(),
        });
        setImmediate(() => {
          child.stdout.end(stdout);
          child.stderr.end('');
          child.emit('close', exitCode, null);
        });
        return child as unknown as ReturnType<typeof spawn>;
      });
  });

  afterEach(() => {
    stop();
    vi.unstubAllEnvs();
  });

  it('reports the input tokens of every model request, the peak and the context window for each dispatch', async () => {
    await runAgent({ agent: 'claude', prompt: 'private prompt', timeoutMs: 20_000, preserveConversation: true });

    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      agent: 'claude',
      model: 'claude-sonnet-5-5',
      exit_code: 0,
      timed_out: false,
      requests: 3,
      input_tokens: [6_120, 48_005, 30_005],
      peak_input_tokens: 48_005,
      last_input_tokens: 30_005,
      context_window: 200_000,
      turns: 3,
      ended: 'success',
    });
    expect(dispatches[0]!.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it('labels a dispatch with the purpose its caller gave', async () => {
    await runAgent({
      agent: 'claude',
      prompt: 'p',
      timeoutMs: 20_000,
      preserveConversation: true,
      purpose: 'selection',
    });

    expect(dispatches[0]).toMatchObject({ purpose: 'selection' });
  });

  it('leaves the purpose out when the caller gave none', async () => {
    await runAgent({ agent: 'claude', prompt: 'p', timeoutMs: 20_000, preserveConversation: true });

    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).not.toHaveProperty('purpose');
  });

  it('keeps prompts, tool output and answers out of the report', async () => {
    await runAgent({ agent: 'claude', prompt: 'private prompt', timeoutMs: 20_000, preserveConversation: true });

    expect(dispatches).toHaveLength(1);
    expect(JSON.stringify(dispatches)).not.toMatch(/private/);
  });

  it('reports a dispatch whose agent does not report context sizes without token figures', async () => {
    stdout = 'plain text answer';
    await runAgent({ agent: 'cursor', prompt: 'p', timeoutMs: 20_000, model: 'auto', preserveConversation: true });

    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({ agent: 'cursor', model: 'auto', requests: 0, input_tokens: [] });
    expect(dispatches[0]).not.toHaveProperty('peak_input_tokens');
    expect(dispatches[0]).not.toHaveProperty('context_window');
  });

  it('reports a failed dispatch with its exit code', async () => {
    exitCode = 1;
    await runAgent({ agent: 'claude', prompt: 'p', timeoutMs: 20_000, preserveConversation: true });

    expect(dispatches[0]).toMatchObject({ exit_code: 1, peak_input_tokens: 48_005 });
  });

  it('stops reporting to a listener once it unsubscribes', async () => {
    const stillListening: AgentDispatchContext[] = [];
    const stopOther = onAgentDispatch((dispatch) => stillListening.push(dispatch));
    stop();
    try {
      await runAgent({ agent: 'claude', prompt: 'p', timeoutMs: 20_000, preserveConversation: true });
    } finally {
      stopOther();
    }

    expect(dispatches).toEqual([]);
    expect(stillListening).toHaveLength(1);
  });

  it('returns the agent result when a listener throws', async () => {
    const stopThrowing = onAgentDispatch(() => {
      throw new Error('listener failed');
    });
    try {
      const result = await runAgent({ agent: 'claude', prompt: 'p', timeoutMs: 20_000, preserveConversation: true });
      expect(result.exitCode).toBe(0);
      expect(dispatches).toHaveLength(1);
    } finally {
      stopThrowing();
    }
  });
});
