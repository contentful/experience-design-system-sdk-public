import type { AgentName } from '../types/agent-name.js';
import type { AgentContextBudget, AgentRunTrace } from '../types/agent-run.js';
import { isRecord } from './agent-event-values.js';

const MAX_MESSAGE_CHARS = 300;
const MAX_CONSUMERS = 10;

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

const optionalCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const short = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, MAX_MESSAGE_CHARS) : undefined;

const charsOf = (value: unknown): number =>
  value === undefined ? 0 : typeof value === 'string' ? value.length : (JSON.stringify(value)?.length ?? 0);

function parseEvents(stdout: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (isRecord(event) && typeof event.type === 'string') events.push(event);
    } catch {
      continue;
    }
  }
  return events;
}

function topBy<T extends { tokens: number }>(entries: T[]): T[] {
  return entries.sort((a, b) => b.tokens - a.tokens).slice(0, MAX_CONSUMERS);
}

function readContextBudget(usage: Record<string, unknown>): AgentContextBudget {
  const categories = Array.isArray(usage.categories) ? usage.categories.filter(isRecord) : [];
  const sumOf = (kind: string): number =>
    categories.filter((entry) => entry.kind === kind).reduce((sum, entry) => sum + count(entry.tokens), 0);
  const used = categories.filter((entry) => entry.kind === 'used' && typeof entry.name === 'string');
  const servers = new Map<string, number>();
  for (const tool of Array.isArray(usage.mcp_tools) ? usage.mcp_tools.filter(isRecord) : []) {
    if (typeof tool.server_name === 'string')
      servers.set(tool.server_name, (servers.get(tool.server_name) ?? 0) + count(tool.tokens));
  }
  const memoryFiles = (Array.isArray(usage.memory_files) ? usage.memory_files.filter(isRecord) : []).map((file) => ({
    type: typeof file.type === 'string' ? file.type : 'unknown',
    tokens: count(file.tokens),
  }));
  return {
    ...(typeof usage.model === 'string' ? { model: usage.model } : {}),
    total: count(usage.raw_max_tokens),
    occupied: count(usage.total_tokens),
    reserved: sumOf('buffer'),
    deferred: sumOf('deferred'),
    free: sumOf('free'),
    categories: Object.fromEntries(used.map((entry) => [entry.name as string, count(entry.tokens)])),
    mcp_servers: topBy([...servers].map(([name, tokens]) => ({ name, tokens }))),
    memory_files: topBy(memoryFiles),
  };
}

function readClaudeTrace(events: Record<string, unknown>[]): AgentRunTrace | undefined {
  const trace: AgentRunTrace = { requests: [], peak_input_tokens: 0, tool_calls: [] };
  const requestIds = new Set<string>();
  let recognized = false;
  for (const event of events) {
    if (event.type === 'system' && event.subtype === 'init') {
      recognized = true;
      if (typeof event.claude_code_version === 'string') trace.cli_version = event.claude_code_version;
      if (typeof event.model === 'string') trace.model = event.model;
      if (Array.isArray(event.tools)) {
        trace.tools = event.tools.length;
        trace.mcp_tools = event.tools.filter((tool) => typeof tool === 'string' && tool.startsWith('mcp__')).length;
      }
      if (Array.isArray(event.mcp_servers))
        trace.mcp_servers = event.mcp_servers
          .filter(isRecord)
          .filter((server) => typeof server.name === 'string')
          .map((server) => ({
            name: server.name as string,
            status: typeof server.status === 'string' ? server.status : 'unknown',
          }));
      if (Array.isArray(event.plugins))
        trace.plugins = event.plugins.flatMap((plugin) =>
          typeof plugin === 'string'
            ? [plugin]
            : isRecord(plugin) && typeof plugin.name === 'string'
              ? [plugin.name]
              : [],
        );
      if (Array.isArray(event.skills)) trace.skills = event.skills.length;
      if (isRecord(event.memory_paths)) trace.memory_files = Object.keys(event.memory_paths).length;
      else if (Array.isArray(event.memory_paths)) trace.memory_files = event.memory_paths.length;
    }
    if (event.type === 'assistant' && isRecord(event.context_usage)) {
      recognized = true;
      trace.context = readContextBudget(event.context_usage);
    }
    if (event.type === 'assistant' && isRecord(event.message)) {
      recognized = true;
      const { message } = event;
      const id = typeof message.id === 'string' ? message.id : undefined;
      if (isRecord(message.usage) && !(id && requestIds.has(id))) {
        if (id) requestIds.add(id);
        const usage = message.usage;
        trace.requests.push({
          input_tokens:
            count(usage.input_tokens) + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens),
          output_tokens: count(usage.output_tokens),
        });
      }
      for (const part of Array.isArray(message.content) ? message.content.filter(isRecord) : []) {
        if (part.type === 'tool_use')
          trace.tool_calls.push({
            name: typeof part.name === 'string' ? part.name : 'unknown',
            input_chars: charsOf(part.input),
          });
      }
    }
    if (event.type === 'user' && isRecord(event.message) && Array.isArray(event.message.content)) {
      const results = event.message.content.filter(isRecord).filter((part) => part.type === 'tool_result');
      for (const part of results) {
        const pending = trace.tool_calls.find((call) => call.result_chars === undefined);
        if (pending) pending.result_chars = charsOf(part.content);
      }
    }
    if (event.type === 'result') {
      recognized = true;
      const turns = optionalCount(event.num_turns);
      if (turns !== undefined) trace.turns = turns;
      const message = short(event.result);
      trace.result = {
        subtype: typeof event.subtype === 'string' ? event.subtype : 'unknown',
        is_error: event.is_error === true,
        ...(message ? { message } : {}),
      };
      const models = isRecord(event.modelUsage) ? Object.values(event.modelUsage).filter(isRecord) : [];
      const window = models.map((model) => optionalCount(model.contextWindow)).find((value) => value !== undefined);
      const maxOutput = models
        .map((model) => optionalCount(model.maxOutputTokens))
        .find((value) => value !== undefined);
      if (window !== undefined) trace.context_window = window;
      if (maxOutput !== undefined) trace.max_output_tokens = maxOutput;
    }
  }
  if (!recognized) return undefined;
  trace.peak_input_tokens = Math.max(0, ...trace.requests.map((request) => request.input_tokens));
  return trace;
}

function readCodexTrace(events: Record<string, unknown>[]): AgentRunTrace | undefined {
  const trace: AgentRunTrace = { requests: [], peak_input_tokens: 0, tool_calls: [] };
  const errors: string[] = [];
  let recognized = false;
  for (const event of events) {
    if (typeof event.type === 'string' && /^(thread|turn|item)\./.test(event.type)) recognized = true;
    if (event.type === 'turn.completed' && isRecord(event.usage))
      trace.requests.push({
        input_tokens: count(event.usage.input_tokens),
        output_tokens: count(event.usage.output_tokens),
      });
    if (event.type === 'item.completed' && isRecord(event.item)) {
      const { item } = event;
      if (item.type === 'error') {
        const message = short(item.message);
        if (message) errors.push(message);
      } else if (item.type === 'command_execution' || item.type === 'mcp_tool_call') {
        trace.tool_calls.push({
          name: item.type,
          input_chars: charsOf(item.type === 'command_execution' ? item.command : item.arguments),
          result_chars: charsOf(item.type === 'command_execution' ? item.aggregated_output : item.result),
        });
      }
    }
    if (event.type === 'turn.failed') {
      const message = short(isRecord(event.error) ? event.error.message : undefined) ?? 'turn failed';
      errors.push(message);
    }
    if (event.type === 'error') {
      recognized = true;
      errors.push(short(event.message) ?? 'error');
    }
  }
  if (!recognized) return undefined;
  trace.peak_input_tokens = Math.max(0, ...trace.requests.map((request) => request.input_tokens));
  if (errors.length) trace.errors = errors;
  return trace;
}

export function readAgentRunTrace(agent: AgentName, stdout: string): AgentRunTrace | undefined {
  if (agent !== 'claude' && agent !== 'codex') return undefined;
  const events = parseEvents(stdout);
  if (!events.length) return undefined;
  return agent === 'claude' ? readClaudeTrace(events) : readCodexTrace(events);
}
