import { describe, expect, it } from 'vitest';
import { readAgentRunTrace } from '../../src/agents/helpers/read-agent-run-trace.js';

const lines = (...events: unknown[]): string => events.map((event) => JSON.stringify(event)).join('\n');

const claudeInit = {
  type: 'system',
  subtype: 'init',
  session_id: '11111111-1111-4111-8111-111111111111',
  claude_code_version: '1.2.3',
  model: 'claude-sonnet-5-5',
  tools: ['Bash', 'Read', 'mcp__docs__search', 'mcp__docs__query'],
  mcp_servers: [
    { name: 'docs', status: 'connected' },
    { name: 'tickets', status: 'needs-auth' },
  ],
  plugins: [{ name: 'plugin-a', path: '/Users/someone/.claude/plugins/a' }],
  skills: ['one', 'two', 'three'],
  memory_paths: { auto: '/Users/someone/.claude/projects/x/memory/' },
};

const assistant = (id: string, usage: Record<string, number>, content: unknown[]) => ({
  type: 'assistant',
  message: { id, usage, content },
});

describe('readAgentRunTrace', () => {
  it('reads the Claude setup, each request once, the tool calls and the result', () => {
    const trace = readAgentRunTrace(
      'claude',
      lines(
        claudeInit,
        assistant(
          'msg_1',
          { input_tokens: 10, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 5_000, output_tokens: 40 },
          [{ type: 'tool_use', name: 'Read', input: { file_path: '/tmp/space-tokens.jsonl' } }],
        ),
        { type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(120_000) }] } },
        assistant('msg_2', { input_tokens: 2, cache_read_input_tokens: 70_000, output_tokens: 0 }, [
          { type: 'thinking' },
        ]),
        assistant('msg_2', { input_tokens: 2, cache_read_input_tokens: 70_000, output_tokens: 0 }, [
          { type: 'text', text: 'x' },
        ]),
        {
          type: 'result',
          subtype: 'success',
          is_error: true,
          num_turns: 2,
          result: 'Prompt is too long',
          modelUsage: { 'claude-sonnet-5-5': { contextWindow: 200_000, maxOutputTokens: 64_000 } },
        },
      ),
    );

    expect(trace).toEqual({
      cli_version: '1.2.3',
      model: 'claude-sonnet-5-5',
      tools: 4,
      mcp_tools: 2,
      mcp_servers: [
        { name: 'docs', status: 'connected' },
        { name: 'tickets', status: 'needs-auth' },
      ],
      plugins: ['plugin-a'],
      skills: 3,
      memory_files: 1,
      requests: [
        { input_tokens: 35_010, output_tokens: 40 },
        { input_tokens: 70_002, output_tokens: 0 },
      ],
      peak_input_tokens: 70_002,
      tool_calls: [{ name: 'Read', input_chars: 39, result_chars: 120_000 }],
      context_window: 200_000,
      max_output_tokens: 64_000,
      turns: 2,
      result: { subtype: 'success', is_error: true, message: 'Prompt is too long' },
    });
  });

  it('reads a /context breakdown as total, occupied, reserved and free with the top consumers', () => {
    const trace = readAgentRunTrace(
      'claude',
      lines(claudeInit, {
        type: 'assistant',
        message: { content: [] },
        context_usage: {
          model: 'claude-sonnet-5-5',
          total_tokens: 13_688,
          raw_max_tokens: 200_000,
          categories: [
            { name: 'System prompt', tokens: 1_575, kind: 'used' },
            { name: 'MCP tools', tokens: 12_113, kind: 'used' },
            { name: 'MCP tools (deferred)', tokens: 43_215, kind: 'deferred' },
            { name: 'Autocompact buffer', tokens: 33_000, kind: 'buffer' },
            { name: 'Free space', tokens: 153_312, kind: 'free' },
          ],
          mcp_tools: [
            { name: 'mcp__a__one', server_name: 'a', tokens: 100 },
            { name: 'mcp__b__one', server_name: 'b', tokens: 9_000 },
            { name: 'mcp__b__two', server_name: 'b', tokens: 3_000 },
          ],
          memory_files: [
            { path: '/Users/someone/project/CLAUDE.md', type: 'Project', tokens: 900 },
            { path: '/Users/someone/.claude/CLAUDE.md', type: 'User', tokens: 4_000 },
          ],
        },
      }),
    );

    expect(trace?.context).toEqual({ total: 200_000, occupied: 13_688, reserved: 33_000, free: 153_312 });
  });

  it('reads Codex turns, tool output sizes and errors from exec JSON', () => {
    const trace = readAgentRunTrace(
      'codex',
      lines(
        { type: 'thread.started', thread_id: '01a275ed-e323-7232-8db8-7bf2190aa28f' },
        { type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'failed to load skill' } },
        { type: 'turn.started' },
        {
          type: 'item.completed',
          item: { id: 'item_1', type: 'command_execution', command: 'rg Button', aggregated_output: 'y'.repeat(500) },
        },
        { type: 'item.completed', item: { id: 'item_2', type: 'web_search', query: 'button docs' } },
        { type: 'item.completed', item: { id: 'item_3', type: 'file_change', changes: [] } },
        { type: 'item.completed', item: { id: 'item_4', type: 'reasoning', text: 'thinking' } },
        { type: 'item.completed', item: { id: 'item_5', type: 'agent_message', text: 'done' } },
        { type: 'item.completed', item: { id: 'item_6', type: 'todo_list', items: [] } },
        { type: 'turn.completed', usage: { input_tokens: 46_449, cached_input_tokens: 22_378, output_tokens: 221 } },
        { type: 'turn.failed', error: { message: 'context window exceeded' } },
      ),
    );

    expect(trace).toEqual({
      requests: [{ input_tokens: 46_449, output_tokens: 221 }],
      peak_input_tokens: 46_449,
      tool_calls: [
        { name: 'command_execution', input_chars: 9, result_chars: 500 },
        { name: 'web_search', input_chars: 0 },
        { name: 'file_change', input_chars: 0 },
      ],
      errors: ['failed to load skill', 'context window exceeded'],
    });
  });

  it('keeps error text short and returns nothing for output that is not an event stream', () => {
    const long = readAgentRunTrace(
      'claude',
      lines({ type: 'result', subtype: 'error', is_error: true, result: 'e'.repeat(2_000) }),
    );
    expect(long?.result?.message).toHaveLength(300);

    expect(readAgentRunTrace('claude', 'plain text answer\nnot json')).toBeUndefined();
    expect(readAgentRunTrace('claude', '')).toBeUndefined();
    expect(readAgentRunTrace('copilot', lines(claudeInit))).toBeUndefined();
  });

  it('ignores malformed usage and tool fields instead of failing', () => {
    const trace = readAgentRunTrace(
      'claude',
      lines(
        { type: 'system', subtype: 'init', tools: 'not-a-list', mcp_servers: [null, { name: 3 }] },
        assistant('msg_1', { input_tokens: -1, output_tokens: 'many' } as unknown as Record<string, number>, [
          { type: 'tool_use' },
        ]),
        { type: 'user', message: { content: 'not-a-list' } },
      ),
    );

    expect(trace).toEqual({
      mcp_servers: [],
      requests: [{ input_tokens: 0, output_tokens: 0 }],
      peak_input_tokens: 0,
      tool_calls: [{ name: 'unknown', input_chars: 0 }],
    });
  });
});
