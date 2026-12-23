import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import * as sessionDb from '../../src/persistence/src/session/repositories/db.js';
import { runGenerateComponentsSession } from '../../src/orchestrators/run-generate-components-session/run-generate-components-session.js';
import {
  finalizeReviewSession,
  loadReviewSessionState,
} from '../../src/orchestrators/review-generated-session/review-generated-session.js';
import type { AgentInvoker } from '../../src/agents/types/invoker.js';

const invoke = vi.hoisted(() => vi.fn<AgentInvoker['invoke']>());
vi.mock('../../src/agents/invoker/create-local-cli-agent-invoker.js', () => ({
  createLocalCliAgentInvoker: () => ({ invoke, checkAuth: async () => 'ok' }),
}));
vi.mock('../../src/orchestrators/run-generate-components-session/helpers/resolve-generate-prompt.js', () => ({
  resolveGeneratePrompt: async () => ({}),
}));
vi.mock('../../src/agents/prompts/build-prompt.js', () => ({
  buildPrompt: async (options: { componentName: string }) => `Generate ${options.componentName}`,
}));

const reply = (...calls: object[]) => ({
  exitCode: 0,
  stdout: calls.map((call) => JSON.stringify(call)).join('\n'),
  stderr: '',
  timedOut: false,
});
const label = (overrides = {}) => ({
  tool: 'classify_prop',
  prop: 'label',
  cdf_type: 'string',
  cdf_category: 'content',
  ...overrides,
});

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
    ['Card', 'Panel'].map((name) => ({
      name,
      source: `src/${name}.tsx`,
      framework: 'react' as const,
      props: [{ name: 'label', type: 'string', required: false }],
      slots: [],
    })),
  );
  ids = new Map(sessionDb.loadRawComponents(db, sessionId).map((c) => [c.name, c.component_id]));
  sessionDb.applyScopeDecisions(db, sessionId, { accepted: [...ids.values()], rejected: [] });
  invoke.mockImplementation(async ({ purpose }) =>
    purpose?.includes('Panel') ? reply(label({ token_kind: '' })) : reply(label()),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  invoke.mockReset();
  db.close();
});

const generate = () =>
  runGenerateComponentsSession({ sessionId, acceptedIds: [...ids.values()], agent: 'codex', promptOverrides: [] });

it('holds the component that still fails after its retries while its sibling generates', async () => {
  const { results } = await generate();

  expect(
    results.map(({ componentName, failed, reviewRequired }) => ({ componentName, failed, reviewRequired })),
  ).toEqual([
    { componentName: 'Card', failed: false, reviewRequired: undefined },
    { componentName: 'Panel', failed: true, reviewRequired: true },
  ]);
  expect(db.prepare('SELECT name, status, needs_review FROM raw_components ORDER BY name').all()).toEqual([
    { name: 'Card', status: 'generated', needs_review: 0 },
    { name: 'Panel', status: 'held', needs_review: 0 },
  ]);
  expect(
    db.prepare("SELECT component_id, reason, pointer FROM component_signals WHERE category = 'hold'").all(),
  ).toEqual([
    { component_id: ids.get('Panel'), reason: results[1]!.error, pointer: `components:${ids.get('Panel')}:2` },
  ]);
});

it('keeps a held component out of everything that applies definitions until review accepts it', async () => {
  await generate();

  expect(sessionDb.loadCDFComponents(db, sessionId).map((c) => c.key)).toEqual(['Card']);
  const review = loadReviewSessionState({ extractSessionId: sessionId });
  const panel = review.entries.find((entry) => entry.key === 'Panel')!;
  expect(panel.generationError).toMatch(/Generation preflight failed[\s\S]*token\.kind/);

  const repaired = {
    ...panel.entry,
    $properties: { label: { $type: 'string' as const, $category: 'content' as const } },
  };
  finalizeReviewSession(sessionId, [
    { ...review.entries.find((entry) => entry.key === 'Card')!, status: 'accepted' },
    { ...panel, entry: repaired, status: 'needs-review' },
  ]);
  expect(sessionDb.loadCDFComponents(db, sessionId).map((c) => c.key)).toEqual(['Card']);
});

function extractDefaultAndValues(name: string) {
  const id = ids.get(name)!;
  db.prepare("UPDATE raw_props SET default_value = 'Untitled' WHERE session_id = ? AND component_id = ?").run(
    sessionId,
    id,
  );
  for (const [position, value] of ['a', 'b'].entries())
    db.prepare(
      "INSERT INTO raw_prop_allowed_values (session_id, component_id, prop_name, value, position) VALUES (?, ?, 'label', ?, ?)",
    ).run(sessionId, id, value, position);
}

it('saves a generated entry loaded and sent back unchanged as it was', async () => {
  await generate();
  extractDefaultAndValues('Card');
  const card = sessionDb.loadCDFComponents(db, sessionId, [ids.get('Card')!]);
  expect(card[0]!.entry.$properties.label).toMatchObject({ $default: 'Untitled', $values: ['a', 'b'] });

  sessionDb.storeCDFComponents(db, sessionId, card);

  expect(sessionDb.loadCDFComponents(db, sessionId, [ids.get('Card')!])).toEqual(card);
});

it('exports exactly the reviewed entry once review accepts a held draft', async () => {
  await generate();
  const panel = loadReviewSessionState({ extractSessionId: sessionId }).entries.find((entry) => entry.key === 'Panel')!;
  const reviewed = {
    $type: 'component' as const,
    $description: 'A reviewed panel.',
    $properties: {
      label: {
        $type: 'string' as const,
        $category: 'content' as const,
        $description: 'The heading.',
        $default: 'Hello',
      },
    },
  };
  extractDefaultAndValues('Panel');
  sessionDb.storeCDFComponents(db, sessionId, [{ ...panel, entry: reviewed }]);

  finalizeReviewSession(sessionId, [{ ...panel, status: 'accepted' }]);

  expect(sessionDb.loadCDFComponents(db, sessionId, [ids.get('Panel')!])).toEqual([
    { componentId: ids.get('Panel'), key: 'Panel', entry: reviewed },
  ]);
  expect(sessionDb.loadRawComponents(db, sessionId, undefined, new Set([ids.get('Panel')!]))[0]).toMatchObject({
    needsReview: false,
    reviewReasons: [],
  });
  expect(db.prepare("SELECT status, cdf_schema FROM raw_components WHERE name = 'Panel'").get()).toEqual({
    status: 'generated',
    cdf_schema: null,
  });
  expect(db.prepare("SELECT resolved_by FROM component_signals WHERE category = 'hold'").all()).toEqual([
    { resolved_by: 'review' },
  ]);
});
