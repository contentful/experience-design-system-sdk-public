import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDispatchContext } from '@contentful/experience-design-system-backend-pipeline/agent-dispatch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dispatchListener = vi.hoisted(() => ({ current: undefined as ((d: AgentDispatchContext) => void) | undefined }));

vi.mock('@contentful/experience-design-system-backend-pipeline/agent-dispatch', () => ({
  onAgentDispatch: (listener: (d: AgentDispatchContext) => void) => {
    dispatchListener.current = listener;
    return () => {};
  },
}));

type DebugStore = typeof import('../src/tui/debug-store.js');

const claudeDispatch: AgentDispatchContext = {
  agent: 'claude',
  model: 'claude-sonnet-5-5',
  exit_code: 0,
  timed_out: false,
  duration_ms: 41_200,
  requests: 3,
  input_tokens: [6_120, 48_005, 30_005],
  peak_input_tokens: 48_005,
  last_input_tokens: 30_005,
  context_window: 200_000,
  turns: 3,
  ended: 'success',
};

describe('agent dispatches in the debug log', () => {
  let home: string;
  let base: string;

  const load = async (): Promise<DebugStore> => {
    await writeFile(
      join(home, 'config.json'),
      JSON.stringify({ debugMode: { enabled: true }, contentfulBaseDir: base }),
    );
    vi.resetModules();
    const store = await import('../src/tui/debug-store.js');
    await vi.waitFor(() => expect(store.currentDebugSessionDir()).toBeDefined());
    return store;
  };

  const readLog = async (store: DebugStore, step: string): Promise<string> => {
    const dir = join(store.currentDebugSessionDir()!, 'import', step);
    const file = (await readdir(dir)).find((name) => name.endsWith('.md'))!;
    return readFile(join(dir, file), 'utf8');
  };

  const dataBlock = (log: string): Record<string, unknown> =>
    JSON.parse(/```json\n([\s\S]*?)\n```/.exec(log)![1]!) as Record<string, unknown>;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'eds-home-'));
    base = await mkdtemp(join(tmpdir(), 'eds-base-'));
    process.env['EDS_HOME'] = home;
    dispatchListener.current = undefined;
  });

  afterEach(async () => {
    for (const event of ['uncaughtException', 'unhandledRejection', 'SIGINT', 'SIGTERM', 'SIGHUP'] as const)
      process.removeAllListeners(event);
    delete process.env['EDS_HOME'];
    await rm(home, { recursive: true, force: true });
    await rm(base, { recursive: true, force: true });
  });

  it('summarizes the context of each dispatch for people and keeps every request in the data', async () => {
    const store = await load();
    store.startDebugRun({ flow: 'import/generation', step: '08-generation', menuOption: 'Generation' });
    dispatchListener.current!(claudeDispatch);
    dispatchListener.current!({
      ...claudeDispatch,
      exit_code: 1,
      input_tokens: [9_000],
      requests: 1,
      peak_input_tokens: 9_000,
      last_input_tokens: 9_000,
      ended: 'error (error_during_execution)',
    });
    await store.finishDebugRun({
      summary: ['Generated 1 component'],
      outputs: { generated: 1 },
      status: 'success',
      exitMethod: 'saved',
    });

    const log = await readLog(store, '08-generation');
    expect(log).toContain('- Agent dispatches: 2');
    expect(log).toContain(
      '  - 1. claude · claude-sonnet-5-5 · 3 requests · input tokens peak 48,005, last 30,005 · context window 200,000 (24% at peak) · 3 turns · 41.2s · success',
    );
    expect(log).toContain(
      '  - 2. claude · claude-sonnet-5-5 · 1 request · input tokens peak 9,000, last 9,000 · context window 200,000 (5% at peak) · 3 turns · 41.2s · exit 1 · error (error_during_execution)',
    );
    expect(dataBlock(log)).toMatchObject({
      generated: 1,
      agent_dispatches: [{ input_tokens: [6_120, 48_005, 30_005] }, { input_tokens: [9_000] }],
    });
  });

  it('starts a dispatch line with its purpose', async () => {
    const store = await load();
    store.startDebugRun({ flow: 'import/extraction', step: '06-extraction', menuOption: 'Extraction' });
    dispatchListener.current!({ ...claudeDispatch, purpose: 'token definitions' });
    await store.finishDebugRun({ summary: ['Selected 0'], outputs: {}, status: 'success', exitMethod: 'saved' });

    expect(await readLog(store, '06-extraction')).toContain(
      '  - 1. token definitions · claude · claude-sonnet-5-5 · 3 requests',
    );
  });

  it('says so when the agent does not report its context size', async () => {
    const store = await load();
    store.startDebugRun({ flow: 'import/extraction', step: '06-extraction', menuOption: 'Extraction' });
    dispatchListener.current!({
      agent: 'cursor',
      model: 'auto',
      exit_code: 0,
      timed_out: true,
      requests: 0,
      input_tokens: [],
    });
    await store.finishDebugRun({ summary: ['Selected 0'], outputs: {}, status: 'error', exitMethod: 'saved' });

    expect(await readLog(store, '06-extraction')).toContain(
      '  - 1. cursor · auto · context size not reported by this agent · timed out',
    );
  });

  it('adds the dispatches to the outputs of a log without a summary', async () => {
    const store = await load();
    store.startDebugRun({ flow: 'import/extraction', step: '06-extraction', menuOption: 'Extraction', inputs: {} });
    dispatchListener.current!(claudeDispatch);
    await store.finishDebugRun({ outputs: { selected: 2 }, status: 'success', exitMethod: 'saved' });

    const log = await readLog(store, '06-extraction');
    expect(log).not.toContain('Agent dispatches:');
    expect(log).toMatch(/## Outputs\n```json\n[\s\S]*"agent_dispatches": \[/);
  });

  it('leaves the log unchanged when no agent was dispatched', async () => {
    const store = await load();
    store.startDebugRun({ flow: 'import/extraction', step: '06-extraction', menuOption: 'Extraction' });
    await store.finishDebugRun({
      summary: ['Selected 0'],
      outputs: { selected: 0 },
      status: 'success',
      exitMethod: 'saved',
    });

    const log = await readLog(store, '06-extraction');
    expect(log).not.toContain('Agent dispatches');
    expect(dataBlock(log)).toEqual({ selected: 0 });
  });

  it('drops a dispatch that finishes while no step is open, so it cannot land in the next step', async () => {
    const store = await load();
    dispatchListener.current!(claudeDispatch);
    store.startDebugRun({ flow: 'import/generation', step: '08-generation', menuOption: 'Generation' });
    await store.finishDebugRun({ summary: ['Generated 0'], outputs: {}, status: 'success', exitMethod: 'saved' });

    expect(await readLog(store, '08-generation')).not.toContain('Agent dispatches');
  });
});
