import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as sessionDb from '../../src/persistence/src/session/repositories/db.js';
import { runGenerateComponentsSession } from '../../src/orchestrators/run-generate-components-session/run-generate-components-session.js';
import {
  resumeMessage,
  runOneGenerateComponent,
} from '../../src/orchestrators/run-generate-components-session/helpers/run-one-generate-component.js';
import type { WaitTurn } from '../../src/orchestrators/run-generate-components-session/helpers/run-generation-pool.js';
import type { GenerateComponentsProgress } from '../../src/orchestrators/run-generate-components-session/types.js';
import type { AgentInvoker, InvokeAgentOptions } from '../../src/agents/types/invoker.js';
import { generatePrompt } from '../helpers/generate-prompt.js';

const invoke = vi.hoisted(() => vi.fn<AgentInvoker['invoke']>());
vi.mock('../../src/agents/invoker/create-local-cli-agent-invoker.js', () => ({
  createLocalCliAgentInvoker: () => ({ invoke, checkAuth: async () => 'ok' }),
}));
vi.mock('../../src/orchestrators/run-generate-components-session/helpers/resolve-generate-prompt.js', () => ({
  resolveGeneratePrompt: async () => ({}),
}));
const revisions = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/orchestrators/run-generate-components-session/helpers/component-source-revision.js', () => ({
  openSourceRevisions: () => (revisions.on ? { revision: () => 'unchanged source', close: () => {} } : undefined),
}));
vi.mock('../../src/agents/prompts/build-prompt.js', () => ({
  buildPrompt: async () => 'Generate a component',
}));

const conversation = { agent: 'claude' as const, id: '00000000-0000-4000-8000-000000000001' };
const reply = (...lines: object[]) => ({
  exitCode: 0,
  stdout: lines.map((line) => JSON.stringify(line)).join('\n'),
  stderr: '',
  timedOut: false,
  conversation,
});
const label = { tool: 'classify_prop', prop: 'label', cdf_type: 'string', cdf_category: 'content' };

let db: DatabaseSync;
let sessionId: string;
let ids: Map<string, string>;

beforeEach(() => {
  db = sessionDb.openPipelineDb(':memory:');
  vi.spyOn(sessionDb, 'openPipelineDb').mockReturnValue(db);
  vi.spyOn(db, 'close').mockImplementation(() => {});
  sessionId = sessionDb.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  sessionDb.storeRawComponents(
    db,
    sessionId,
    ['Badge', 'Card', 'Item'].map((name) => ({
      name,
      source: `src/${name}.tsx`,
      framework: 'react' as const,
      props: [{ name: 'label', type: 'string', required: false }],
      slots: [],
    })),
  );
  ids = new Map(sessionDb.loadRawComponents(db, sessionId).map((c) => [c.name, c.component_id]));
  const link = db.prepare(
    "INSERT INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by) VALUES (?, ?, 'renders', '', ?, 'host')",
  );
  link.run(sessionId, ids.get('Card')!, ids.get('Badge')!);
  link.run(sessionId, ids.get('Card')!, ids.get('Item')!);
  sessionDb.applyScopeDecisions(db, sessionId, { accepted: [...ids.values()], rejected: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
  invoke.mockReset();
  db.close();
});

describe('waiting for a pending child', () => {
  it('suspends the parent, resumes its conversation with the child findings and applies the resumed reply', async () => {
    let releaseItem!: () => void;
    const item = new Promise<void>((resolve) => (releaseItem = resolve));
    const calls: InvokeAgentOptions[] = [];
    invoke.mockImplementation(async (options) => {
      calls.push(options);
      if (options.purpose?.includes('Badge')) return reply(label);
      if (options.purpose?.includes('Item')) {
        await item;
        return reply(label);
      }
      return options.conversation ? reply(label) : reply({ wait: ids.get('Item') });
    });
    const events: GenerateComponentsProgress[] = [];

    const { results } = await runGenerateComponentsSession({
      sessionId,
      acceptedIds: [...ids.values()],
      agent: 'claude',
      promptOverrides: [],
      onProgress: (event) => {
        events.push(event);
        if (event.kind === 'component:waiting' && event.state === 'suspended') releaseItem();
      },
    });

    expect(results.map((result) => result.failed)).toEqual([false, false, false]);
    const card = calls.filter((call) => call.purpose?.includes('Card'));
    expect(card.map((call) => call.purpose)).toEqual(['generate Card', 'resume Card']);
    expect(card[0]!.env?.EDS_GENERATION_WAIT).toBe('1');
    expect(card[1]!.conversation).toEqual(conversation);
    const [findings, instruction] = card[1]!.prompt.split('\n');
    expect(JSON.parse(findings!)).toMatchObject({
      id: ids.get('Item'),
      findings: true,
      props: [{ name: 'label', cdfType: 'string', cdfCategory: 'content' }],
    });
    expect(instruction).toBe('Continue and reply with the complete tool calls.');
    expect(
      events.flatMap((event) => (event.kind === 'component:waiting' ? [`${event.name} ${event.state}`] : [])),
    ).toEqual(['Card suspended', 'Card resumed']);
    expect(
      db
        .prepare('SELECT attempt, status, reply_text FROM agent_calls WHERE subject_id = ? ORDER BY attempt')
        .all(ids.get('Card')!),
    ).toEqual([{ attempt: 1, status: 'accepted', reply_text: JSON.stringify(label) }]);
  });

  it('never keeps a reply that came after a wait for quick resume', async () => {
    revisions.on = true;
    const dir = mkdtempSync(join(tmpdir(), 'eds-wait-replies-'));
    const file = join(dir, 'agent-replies.sqlite');
    const answeredFromPrompt = { trace: { tool_calls: [] } as never };
    let releaseItem!: () => void;
    const item = new Promise<void>((resolve) => (releaseItem = resolve));
    invoke.mockImplementation(async (options) => {
      if (options.purpose?.includes('Badge')) return reply(label);
      if (options.purpose?.includes('Item')) {
        await item;
        return { ...reply(label), ...answeredFromPrompt };
      }
      return options.conversation
        ? { ...reply(label, { tool: 'classify_component', description: 'A card' }), ...answeredFromPrompt }
        : reply({ wait: ids.get('Item') });
    });
    try {
      const { results } = await runGenerateComponentsSession({
        sessionId,
        acceptedIds: [...ids.values()],
        agent: 'claude',
        promptOverrides: [],
        agentReplies: { file, projectPath: '/work/site' },
        onProgress: (event) => {
          if (event.kind === 'component:waiting' && event.state === 'suspended') releaseItem();
        },
      });

      expect(results.map((result) => result.failed)).toEqual([false, false, false]);
      const store = new DatabaseSync(file, { readOnly: true });
      const kept = store.prepare('SELECT reply_text FROM agent_replies').all() as Array<{ reply_text: string }>;
      store.close();
      expect(kept.map((row) => row.reply_text)).toEqual([JSON.stringify(label)]);
    } finally {
      revisions.on = false;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats a wait line as a reply on a runtime that cannot resume', async () => {
    invoke.mockImplementation(async (options) =>
      options.purpose?.includes('Card') ? reply({ wait: ids.get('Item') }) : reply(label),
    );

    const { results } = await runGenerateComponentsSession({
      sessionId,
      acceptedIds: [...ids.values()],
      agent: 'codex',
      promptOverrides: [],
    });

    expect(results[1]).toMatchObject({ failed: true, failureKind: 'preflight' });
    expect(invoke.mock.calls.every(([options]) => options.env?.EDS_GENERATION_WAIT === undefined)).toBe(true);
    expect(invoke.mock.calls.some(([options]) => options.conversation)).toBe(false);
  });
});

describe('limits on waiting', () => {
  const run = (waitFor: (childId: string) => WaitTurn) => {
    const card = sessionDb.loadRawComponents(db, sessionId).find((c) => c.name === 'Card')!;
    return runOneGenerateComponent(
      {
        db,
        sessionId,
        invoker: { invoke, checkAuth: async () => 'ok' },
        agent: 'claude',
        model: undefined,
        verbose: false,
        prompt: generatePrompt('Generate Card'),
        readCommand: 'node /eds/read.mjs',
        dbPath: '/eds/pipeline.db',
        startedAt: '9999-01-01T00:00:00.000Z',
        componentReferences: new Map(),
        replies: undefined,
        onProgress: undefined,
        waitFor,
      },
      card,
      0,
      2,
    );
  };

  it('suspends at most twice, then answers with the current state and stops offering the wait', async () => {
    const waitFor = vi.fn((): WaitTurn => ({ state: 'suspended', resumed: Promise.resolve() }));
    invoke
      .mockResolvedValueOnce(reply({ wait: ids.get('Item') }))
      .mockResolvedValueOnce(reply({ wait: ids.get('Item') }))
      .mockResolvedValueOnce(reply({ wait: ids.get('Item') }))
      .mockResolvedValueOnce(reply(label));

    expect(await run(waitFor)).toMatchObject({ failed: false });

    expect(waitFor).toHaveBeenCalledTimes(2);
    const calls = invoke.mock.calls.map(([options]) => options);
    expect(calls.map((call) => call.env?.EDS_GENERATION_WAIT)).toEqual(['1', '1', undefined, undefined]);
    expect(calls[3]!.prompt).toBe(resumeMessage({ id: ids.get('Item'), findings: false, pending: true }));
  });

  it('answers a cycle without suspending', async () => {
    invoke.mockResolvedValueOnce(reply({ wait: ids.get('Item') })).mockResolvedValueOnce(reply(label));

    expect(await run(() => ({ state: 'cycle' }))).toMatchObject({ failed: false });

    expect(invoke.mock.calls[1]![0].prompt).toBe(
      resumeMessage({ id: ids.get('Item'), pending: false, reason: 'cycle' }),
    );
  });

  it('stops resuming after the last answered wait and sends the reply through validation', async () => {
    invoke.mockResolvedValue(reply({ wait: ids.get('Item') }));

    expect(await run(() => ({ state: 'settled' }))).toMatchObject({ failed: true, failureKind: 'preflight' });

    expect(invoke.mock.calls.map(([options]) => options.purpose)).toEqual([
      'generate Card',
      'resume Card',
      'resume Card',
      'resume Card',
      'generate Card (attempt 2)',
      'resume Card (attempt 2)',
      'resume Card (attempt 2)',
      'resume Card (attempt 2)',
    ]);
  });
});
