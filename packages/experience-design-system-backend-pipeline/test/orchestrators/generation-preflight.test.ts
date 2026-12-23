import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { buildCDF, validateCDF } from '@contentful/experience-design-system-types';
import {
  getOrCreateSession,
  loadCDFComponents,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { runOneGenerateComponent } from '../../src/orchestrators/run-generate-components-session/helpers/run-one-generate-component.js';
import { CONTINUE_PROMPT } from '../../src/orchestrators/run-generate-components-session/helpers/probe-agent-context.js';
import type { AgentInvoker } from '../../src/agents/types/invoker.js';
import type { AgentCallReply } from '../../src/agents/services/run-agent-call.js';
import type { AgentReplyStore } from '../../src/persistence/src/agent-replies/agent-reply-store.js';
import type { GenerateComponentsProgress } from '../../src/orchestrators/run-generate-components-session/types.js';

const buildPrompt = vi.hoisted(() => vi.fn(async (_options: Record<string, unknown>) => 'Generate Card'));
vi.mock('../../src/agents/prompts/build-prompt.js', () => ({ buildPrompt }));

const databases: DatabaseSync[] = [];
const heldEntries = (db: DatabaseSync, sessionId: string) =>
  loadCDFComponents(db, sessionId, undefined, { includeHeld: true });
const holdState = (db: DatabaseSync) => ({
  component: db.prepare('SELECT status, needs_review FROM raw_components').get(),
  signals: db.prepare("SELECT reason, pointer, resolved_by FROM component_signals WHERE category = 'hold'").all(),
});
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.useRealTimers();
});

const propCall = (overrides = {}) => ({
  tool: 'classify_prop',
  prop: 'label',
  cdf_type: 'string',
  cdf_category: 'content',
  ...overrides,
});
const output = (...calls: object[]) => ({
  exitCode: 0,
  stdout: calls.map((call) => JSON.stringify(call)).join('\n'),
  stderr: '',
  timedOut: false,
});

function setup(
  outputs: ReturnType<typeof output>[],
  props: Parameters<typeof storeRawComponents>[2][number]['props'] = [
    { name: 'label', type: 'string', required: false },
  ],
  agent: 'codex' | 'claude' = 'codex',
  replies?: AgentReplyStore,
) {
  const db = openPipelineDb(':memory:');
  databases.push(db);
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  storeRawComponents(db, sessionId, [
    {
      name: 'Card',
      source: 'src/Card.tsx',
      framework: 'react',
      props,
      slots: [{ name: 'children', isDefault: true }],
    },
  ]);
  const component = loadRawComponents(db, sessionId)[0]!;
  const invoke = vi.fn<AgentInvoker['invoke']>();
  for (const result of outputs) invoke.mockResolvedValueOnce(result);
  const events: GenerateComponentsProgress[] = [];
  const run = () =>
    runOneGenerateComponent(
      {
        db,
        sessionId,
        invoker: { invoke, checkAuth: async () => 'ok' },
        agent,
        model: undefined,
        tokensInline: undefined,
        tokenMapInline: undefined,
        verbose: false,
        skillPathOverride: undefined,
        skillContentOverride: undefined,
        space: null,
        readCommand: 'node /eds/read.mjs',
        readUsage: 'READ component COMPONENT_ID: read one component by id.',
        dbPath: '/eds/pipeline.db',
        startedAt: '2026-01-01T00:00:00.000Z',
        componentKey: { id: component.component_id, key: component.name, file: component.source },
        componentReferences: new Map([['Card', [component.component_id]]]),
        replies,
        sourceRevision: 'unchanged source',
        onProgress: (event) => events.push(event),
        waitFor: () => ({ state: 'settled' }),
      },
      component,
      0,
      1,
    );
  return { db, sessionId, invoke, events, run };
}

describe('generation agent preflight', () => {
  const nullableChoice = {
    name: 'label',
    type: "'primary' | 'default' | 'dashed' | null",
    required: false,
    defaultValue: 'null',
    allowedValues: ['primary', 'default', 'dashed'],
  };
  const choiceCall = (overrides = {}) =>
    propCall({ cdf_category: 'design', required: false, values: ['primary', 'default', 'dashed'], ...overrides });

  it('generates a nullable finite choice whose source default is null without a default', async () => {
    const { db, sessionId, invoke, run } = setup([output(choiceCall())], [nullableChoice]);
    const result = await run();

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.failed).toBe(false);
    expect(loadCDFComponents(db, sessionId)[0]!.entry.$properties.label).toEqual({
      $type: 'string',
      $category: 'design',
      $values: ['primary', 'default', 'dashed'],
    });
    expect(validateCDF(buildCDF(loadCDFComponents(db, sessionId), [])).valid).toBe(true);
  });

  it('names the field of a definition that stays invalid after retries', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const invalid = output(choiceCall({ default: 'secondary' }));
    const { run } = setup([invalid, invalid], [{ ...nullableChoice, defaultValue: "'primary'" }]);
    const result = await run();

    expect(result).toMatchObject({ failed: true, failureKind: 'preflight', reviewRequired: true });
    expect(result.error).toMatch(/label.*\/\$default: Value outside declared domain/);
  });

  it.each(['undefined', ' null '])('projects no default for the %j source default', async (defaultValue) => {
    const { db, sessionId, run } = setup(
      [output(propCall({ cdf_type: 'boolean', cdf_category: 'state' }))],
      [{ name: 'label', type: 'boolean | null', required: false, defaultValue }],
    );
    await run();

    expect(loadCDFComponents(db, sessionId)[0]!.entry.$properties.label).toEqual({
      $type: 'boolean',
      $category: 'state',
    });
  });

  it('names the component by id, export key and file, and puts none of its data in the prompt', async () => {
    buildPrompt.mockClear();
    const { db, sessionId, run } = setup([output(propCall())]);
    await run();

    const [component] = loadRawComponents(db, sessionId);
    const options = buildPrompt.mock.calls[0]![0];
    expect(options.componentKeysInline).toBe(
      JSON.stringify([{ id: component!.component_id, key: 'Card', file: 'src/Card.tsx' }]),
    );
    expect(options).toMatchObject({ readToolCommand: 'node /eds/read.mjs', componentName: 'Card' });
    expect(options).not.toHaveProperty('rawComponentsInline');
    expect(options).not.toHaveProperty('componentSourceRefs');
  });

  it('reports the prompt size when the agent call fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const failure = { exitCode: 1, stdout: '', stderr: 'Prompt is too long', timedOut: false };
    const { run } = setup([failure, failure]);
    const pending = run();
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    await vi.runAllTimersAsync();

    expect((await pending).error).toBe('agent exited with code 1 — Prompt is too long (initial task: 13 characters)');
  });

  it('when Claude runs out of context, logs its context budget, compacts the conversation and continues it', async () => {
    const trace = {
      requests: [{ input_tokens: 210_000, output_tokens: 0 }],
      peak_input_tokens: 210_000,
      tool_calls: [],
    };
    const conversation = { agent: 'claude' as const, id: '6f1d1c3e-2b8a-4c55-9a43-6f0f6a3e2c11' };
    const failure = { exitCode: 1, stdout: '', stderr: 'Prompt is too long', timedOut: false, trace, conversation };
    const context = { total: 200_000, occupied: 41_000, reserved: 33_000, free: 126_000 };
    const probe = {
      exitCode: 0,
      stdout: '## Context Usage',
      stderr: '',
      timedOut: false,
      trace: { requests: [], peak_input_tokens: 0, tool_calls: [], context },
    };
    const compacted = { exitCode: 1, stdout: '', stderr: '', timedOut: false, conversation };
    const { invoke, run } = setup([failure, probe, compacted, output(propCall())], undefined, 'claude');
    const result = await run();

    expect(invoke.mock.calls.map(([options]) => options.prompt)).toEqual([
      'Generate Card',
      '/context',
      '/compact',
      CONTINUE_PROMPT,
    ]);
    expect(invoke.mock.calls.map(([options]) => options.purpose)).toEqual([
      'generate Card',
      'context probe for Card',
      'compact Card',
      'continue Card after compact',
    ]);
    const isolated = {
      readCommand: 'node /eds/read.mjs',
      strictMcpConfig: true,
      env: expect.objectContaining({
        CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
        EDS_PIPELINE_DB_PATH: '/eds/pipeline.db',
        EDS_AGENT_CALL_ID: expect.stringMatching(/^components:[0-9a-f]{12}:1$/),
      }),
    };
    expect(invoke.mock.calls[0]![0]).toMatchObject(isolated);
    expect(invoke.mock.calls[1]![0]).toMatchObject(isolated);
    expect(invoke.mock.calls[0]![0]).not.toHaveProperty('tools');
    expect(invoke.mock.calls[1]![0]).not.toHaveProperty('conversation');
    expect(invoke.mock.calls[2]![0]).toMatchObject({ conversation });
    expect(invoke.mock.calls[3]![0]).toMatchObject({ conversation });
    expect(result.failed).toBe(false);
    expect(result.diagnostics?.context_probe).toEqual(context);
    expect(result.diagnostics?.attempts.map((attempt) => attempt.trace)).toEqual([trace, undefined]);
  });

  it('offers a reply continued after compaction to keep without its trace, which covers only the continuation', async () => {
    const trace = { requests: [], peak_input_tokens: 0, tool_calls: [] };
    const conversation = { agent: 'claude' as const, id: '6f1d1c3e-2b8a-4c55-9a43-6f0f6a3e2c11' };
    const failure = { exitCode: 1, stdout: '', stderr: 'Prompt is too long', timedOut: false, trace, conversation };
    const probe = { ...output(), trace };
    const compacted = { exitCode: 1, stdout: '', stderr: '', timedOut: false, conversation };
    const kept: AgentCallReply[] = [];
    const replies: AgentReplyStore = {
      reuse: () => ({ find: () => undefined, keep: (reply) => void kept.push(reply) }),
      close: () => {},
    };
    const { run } = setup(
      [failure, probe, compacted, { ...output(propCall()), trace, conversation }],
      undefined,
      'claude',
      replies,
    );

    await run();

    expect(kept).toHaveLength(1);
    expect(kept[0]!.result).not.toHaveProperty('trace');
  });

  it('rolls back an invalid CDF and immediately regenerates with validation feedback', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { db, sessionId, invoke, events, run } = setup([
      output(propCall({ token_kind: '', description: 'Rejected description', default: 'Rejected default' })),
      output(propCall()),
    ]);
    const result = await run();

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls.map(([options]) => options.purpose)).toEqual([
      'generate Card',
      'generate Card (attempt 2)',
    ]);
    expect(invoke.mock.calls[1]![0].prompt).toContain('Generation preflight');
    expect(invoke.mock.calls[1]![0].prompt).toContain('$token.kind');
    expect(invoke.mock.calls[1]![0].prompt).toContain('Token kind requires token representation');
    expect(result.failed).toBe(false);
    const document = buildCDF(loadCDFComponents(db, sessionId), []);
    expect(validateCDF(document).valid).toBe(true);
    expect(document).toHaveProperty('Card.$properties.label', { $type: 'string', $category: 'content' });
    expect(events.filter((event) => event.kind === 'component:completed')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains the final invalid proposal for review after bounded retries without caching it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const invalid = output(propCall({ token_kind: '' }));
    const { db, sessionId, invoke, events, run } = setup([invalid, invalid]);
    const result = await run();

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(result.failed).toBe(true);
    expect(result.failureKind).toBe('preflight');
    expect(result.error).toContain('$token.kind');
    expect(result.error).toContain('Token kind requires token representation');
    expect(result.reviewRequired).toBe(true);
    expect(heldEntries(db, sessionId)[0]?.entry.$properties.label).toEqual({
      $type: 'string',
      $category: 'content',
      '$token.kind': '',
    });
    expect(db.prepare('SELECT cdf_type FROM raw_props').get()).toEqual({ cdf_type: null });
    expect(events.some((event) => event.kind === 'component:completed')).toBe(false);
  });

  it('keeps the final invented slot and valid fields visible instead of dropping the proposal', async () => {
    const first = output(propCall({ description: 'First attempt' }), {
      tool: 'classify_slot',
      slot: 'invented',
      description: 'First slot',
    });
    const last = output(propCall({ description: 'Last attempt' }), {
      tool: 'classify_slot',
      slot: 'invented',
      description: 'Last slot',
    });
    const { db, sessionId, events, run } = setup([first, last]);
    const result = await run();
    expect(result).toMatchObject({ failed: true, failureKind: 'preflight', reviewRequired: true });
    const entry = heldEntries(db, sessionId)[0]!.entry;
    expect(entry.$properties.label.$description).toBe('Last attempt');
    expect(entry.$slots?.invented?.$description).toBe('Last slot');
    expect(events.at(-1)?.kind).toBe('component:review-required');
  });

  it.each([
    { call: propCall({ cdf_type: 'enum', values: [] }), expected: { $type: 'enum', $values: [] } },
    { call: propCall({ cdf_type: 'impossible' }), expected: { $type: 'impossible' } },
    {
      call: propCall({ cdf_type: 'token', token_kind: 'impossible' }),
      expected: { $type: 'token', '$token.kind': 'impossible' },
    },
  ])('retains invalid classification details for manual repair: %j', async ({ call, expected }) => {
    const { db, sessionId, run } = setup([output(call), output(call)]);
    expect((await run()).reviewRequired).toBe(true);
    expect(heldEntries(db, sessionId)[0]?.entry.$properties.label).toMatchObject(expected);
  });

  it('keeps unknown allowed-component references in the review proposal', async () => {
    const invalid = output(propCall(), {
      tool: 'classify_slot',
      slot: 'children',
      allowed_components: ['MissingComponent'],
    });
    const { db, sessionId, run } = setup([invalid, invalid]);
    await run();
    expect(heldEntries(db, sessionId)[0]?.entry.$slots?.children.$allowedComponents).toEqual(['MissingComponent']);
  });

  it('holds a component that still fails after its retries, with the reason as a hold signal on the last call', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const invalid = output(propCall({ token_kind: '' }));
    const { db, sessionId, run } = setup([invalid, invalid]);
    const result = await run();
    const [component] = loadRawComponents(db, sessionId);

    expect(holdState(db)).toEqual({
      component: { status: 'held', needs_review: 0 },
      signals: [{ reason: result.error, pointer: `components:${component!.component_id}:2`, resolved_by: null }],
    });
    expect(loadCDFComponents(db, sessionId)).toEqual([]);
  });

  it.each([
    ['times out', { exitCode: 0, stdout: '', stderr: '', timedOut: true }, /^timed out after/],
    ['exits with an error', { exitCode: 1, stdout: '', stderr: 'boom', timedOut: false }, /agent exited with code 1/],
  ])('holds a component whose agent %s instead of failing the run', async (_case, failure, reason) => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { db, sessionId, events, run } = setup([failure, failure]);
    const pending = run();
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toMatchObject({ failed: true, reviewRequired: true });
    expect(result).not.toHaveProperty('failureKind');
    expect(holdState(db).component).toEqual({ status: 'held', needs_review: 0 });
    expect(holdState(db).signals).toEqual([expect.objectContaining({ reason: expect.stringMatching(reason) })]);
    expect(heldEntries(db, sessionId)).toHaveLength(1);
    expect(events.at(-1)?.kind).toBe('component:review-required');
  });

  it('releases a held component when a later generation succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const invalid = output(propCall({ token_kind: '' }));
    const { db, invoke, run } = setup([invalid, invalid]);
    await run();
    invoke.mockResolvedValueOnce(output(propCall()));
    expect((await run()).failed).toBe(false);

    expect(holdState(db)).toEqual({ component: { status: 'generated', needs_review: 0 }, signals: [] });
  });

  it('replaces a retained draft after a later successful generation and clears its warning', async () => {
    const invalid = output(propCall({ cdf_type: 'enum', values: [] }));
    const { db, sessionId, invoke, run } = setup([invalid, invalid]);
    await run();
    invoke.mockResolvedValueOnce(output(propCall({ cdf_type: 'string', values: ['primary', 'secondary'] })));
    expect((await run()).failed).toBe(false);
    expect(loadCDFComponents(db, sessionId)[0]?.entry.$properties.label.$values).toEqual(['primary', 'secondary']);
    expect(db.prepare('SELECT cdf_schema FROM raw_components').get()).toEqual({ cdf_schema: null });
  });

  it('regenerates when a classification leaves the representation unresolved', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { invoke, run } = setup([
      output({ tool: 'classify_prop', prop: 'label', cdf_category: 'content', reason: 'Not sure yet' }),
      output(propCall()),
    ]);
    expect((await run()).failed).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]![0].prompt).toContain('classification requires a cdf_type');
  });

  it('regenerates when an invalid classification was skipped beside valid tool calls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { invoke, run } = setup([
      output({ tool: 'classify_component', description: 'Card' }, propCall({ cdf_type: 'impossible' })),
      output(propCall()),
    ]);
    expect((await run()).failed).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]![0].prompt).toContain('cdf_type');
    expect(invoke.mock.calls[1]![0].prompt).toContain('Invalid representation type');
  });

  it.each([
    { tool: 'classify_slot', slot: 'invented' },
    propCall({ prop: 'invented' }),
    { tool: 'classify_slot', slot: 'children', allowed_components: ['MissingComponent'] },
  ])('regenerates invented references instead of dropping them: %j', async (call) => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { invoke, run } = setup([output(propCall(), call), output(propCall())]);
    expect((await run()).failed).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]![0].prompt).toContain('Generation preflight');
  });

  it('leaves cycle checks to review when the referenced component exists', async () => {
    const { invoke, run } = setup([
      output(propCall(), { tool: 'classify_slot', slot: 'children', allowed_components: ['Card'] }),
    ]);
    expect((await run()).failed).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it.each([
    propCall({ cdf_type: 'enum' }),
    propCall({ cdf_type: 'enum', values: [] }),
    propCall({ cdf_type: 'token', token_kind: 'impossible' }),
  ])('regenerates classifications that violate the generation contract: %j', async (call) => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { invoke, run } = setup([output(call), output(propCall())]);
    expect((await run()).failed).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each([
    propCall(),
    propCall({ cdf_type: 'token', cdf_category: 'design' }),
    propCall({ cdf_type: 'token', cdf_category: 'design', token_kind: 'color' }),
    propCall({ cdf_type: 'string', values: ['small', 'large'] }),
  ])('accepts valid output or a token kind that can be settled later: %j', async (call) => {
    const { invoke, run } = setup([output(call)]);
    expect((await run()).failed).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
