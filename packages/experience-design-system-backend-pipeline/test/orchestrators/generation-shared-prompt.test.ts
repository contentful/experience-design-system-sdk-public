import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import * as sessionDb from '../../src/persistence/src/session/repositories/db.js';
import { runGenerateComponentsSession } from '../../src/orchestrators/run-generate-components-session/run-generate-components-session.js';
import { parseAgentCallId } from '../../src/agents/services/run-agent-call.js';
import type { AgentName } from '../../src/agents/types/agent-name.js';
import type { AgentInvoker, InvokeAgentOptions } from '../../src/agents/types/invoker.js';

vi.hoisted(() => {
  process.env['EDS_GENERATE_CONCURRENCY'] = '2';
  process.env['EDS_RETRY_BACKOFF_MS'] = '0';
});
const invoke = vi.hoisted(() => vi.fn<AgentInvoker['invoke']>());
vi.mock('../../src/agents/invoker/create-local-cli-agent-invoker.js', () => ({
  createLocalCliAgentInvoker: () => ({ invoke, checkAuth: async () => 'ok' }),
}));
vi.mock('../../src/orchestrators/run-generate-components-session/helpers/resolve-generate-prompt.js', () => ({
  resolveGeneratePrompt: async () => ({}),
}));

const PROPS: Record<string, string> = { Card: 'title', Button: 'label', Badge: 'tone' };

let db: DatabaseSync;
let sessionId: string;
let names: Map<string, string>;

const subject = (options: InvokeAgentOptions) => parseAgentCallId(options.env?.EDS_AGENT_CALL_ID ?? '')!;
const classify = (prop: string) => ({
  exitCode: 0,
  stdout: JSON.stringify({ tool: 'classify_prop', prop, cdf_type: 'string', cdf_category: 'content' }),
  stderr: '',
  timedOut: false,
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const run = (agent: AgentName) =>
  runGenerateComponentsSession({ sessionId, acceptedIds: [...names.keys()], agent, promptOverrides: [] });

beforeEach(() => {
  db = sessionDb.openPipelineDb(':memory:');
  vi.spyOn(sessionDb, 'openPipelineDb').mockReturnValue(db);
  vi.spyOn(db, 'close').mockImplementation(() => {});
  sessionId = sessionDb.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  sessionDb.storeRawComponents(
    db,
    sessionId,
    Object.entries(PROPS).map(([name, prop]) => ({
      name,
      source: `src/${name}.tsx`,
      framework: 'react' as const,
      props: [{ name: prop, type: 'string', required: false }],
      slots: [],
    })),
  );
  names = new Map(sessionDb.loadRawComponents(db, sessionId).map((c) => [c.component_id, c.name]));
  sessionDb.applyScopeDecisions(db, sessionId, { accepted: [...names.keys()], rejected: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
  invoke.mockReset();
  db.close();
});

describe('one generate prompt for every component', () => {
  it('sends the same prompt to every call, naming no component, and each call gets its own assignment', async () => {
    let active = 0;
    let peak = 0;
    invoke.mockImplementation(async (options) => {
      peak = Math.max(peak, ++active);
      await tick();
      active--;
      return classify(PROPS[names.get(subject(options).subjectId)!]!);
    });

    const { results } = await run('codex');

    expect(results.map((result) => result.failed)).toEqual([false, false, false]);
    const prompts = new Set(invoke.mock.calls.map(([options]) => options.prompt));
    expect(prompts.size).toBe(1);
    const [prompt] = [...prompts];
    for (const [id, name] of names) {
      expect(prompt).not.toContain(id);
      expect(prompt).not.toContain(`src/${name}.tsx`);
    }
    expect(prompt).not.toContain('"key":');
    expect(prompt).toContain('READ work');
    expect(invoke.mock.calls.map(([options]) => subject(options).subjectId).sort()).toEqual([...names.keys()].sort());
    expect(peak).toBe(2);
  });

  it('gives a retry the same assignment under its next attempt', async () => {
    const card = [...names].find(([, name]) => name === 'Card')![0];
    invoke.mockImplementation(async (options) => {
      const call = subject(options);
      const prop = PROPS[names.get(call.subjectId)!]!;
      return call.subjectId === card && call.attempt === 1 ? classify('ghost') : classify(prop);
    });

    const { results } = await run('codex');

    expect(results.every((result) => !result.failed)).toBe(true);
    expect(
      invoke.mock.calls.map(([options]) => options.env?.EDS_AGENT_CALL_ID).filter((id) => id?.includes(card)),
    ).toEqual([`components:${card}:1`, `components:${card}:2`]);
  });
});

describe('warm-up call', () => {
  const timeline = () => {
    const events: string[] = [];
    invoke.mockImplementation(async (options) => {
      const id = subject(options).subjectId;
      events.push(`start ${names.get(id)}`);
      await tick();
      events.push(`end ${names.get(id)}`);
      return classify(PROPS[names.get(id)!]!);
    });
    return events;
  };

  it('on claude, runs the first component alone before the pool starts', async () => {
    const events = timeline();

    await run('claude');

    expect(events[0]).toMatch(/^start /);
    expect(events[1]).toBe(events[0]!.replace('start', 'end'));
    expect(events.slice(2, 4).every((event) => event.startsWith('start '))).toBe(true);
  });

  it('on other runtimes, starts the pool at once', async () => {
    const events = timeline();

    await run('codex');

    expect(events.slice(0, 2).every((event) => event.startsWith('start '))).toBe(true);
  });
});
