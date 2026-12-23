import { afterEach, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import {
  applyScopeDecisions,
  getOrCreateSession,
  loadCDFComponents,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { runOneGenerateComponent } from '../../src/orchestrators/run-generate-components-session/helpers/run-one-generate-component.js';
import type { AgentInvoker } from '../../src/agents/types/invoker.js';

vi.mock('../../src/agents/prompts/build-prompt.js', () => ({ buildPrompt: vi.fn(async () => 'Generate Button') }));

let db: DatabaseSync | undefined;
afterEach(() => {
  db?.close();
  vi.useRealTimers();
});

const output = (...calls: object[]) => ({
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

it('validates each of two same-name components against its own generated entry', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  db = openPipelineDb(':memory:');
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  storeRawComponents(db, sessionId, [
    {
      name: 'Button',
      source: 'src/Button.tsx',
      framework: 'react',
      props: [
        { name: 'label', type: 'string', required: false },
        { name: 'size', type: 'string', required: false },
      ],
      slots: [],
    },
    {
      name: 'Button',
      source: 'src/legacy/Button.tsx',
      framework: 'react',
      props: [
        {
          name: 'label',
          type: "'primary' | 'secondary'",
          required: false,
          defaultValue: "'tertiary'",
          allowedValues: ['primary', 'secondary'],
        },
      ],
      slots: [],
    },
  ]);
  const components = loadRawComponents(db, sessionId);
  const primary = components.find((component) => component.source === 'src/Button.tsx')!;
  const legacy = components.find((component) => component.source === 'src/legacy/Button.tsx')!;
  applyScopeDecisions(db, sessionId, { accepted: [primary.component_id, legacy.component_id], rejected: [] });

  const invalid = output(label({ cdf_category: 'design', values: ['primary', 'secondary'] }));
  const invoke = vi
    .fn<AgentInvoker['invoke']>()
    .mockResolvedValueOnce(
      output(label(), { tool: 'classify_prop', prop: 'size', cdf_type: 'string', cdf_category: 'content' }),
    )
    .mockResolvedValueOnce(invalid)
    .mockResolvedValueOnce(invalid);
  const run = (component: (typeof components)[number]) =>
    runOneGenerateComponent(
      {
        db: db!,
        sessionId,
        invoker: { invoke, checkAuth: async () => 'ok' },
        agent: 'codex',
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
        componentReferences: new Map([['Button', [primary.component_id, legacy.component_id]]]),
        replies: undefined,
        onProgress: undefined,
        waitFor: () => ({ state: 'settled' }),
      },
      component,
      0,
      2,
    );

  expect(await run(primary)).toMatchObject({ failed: false });
  const legacyResult = await run(legacy);

  expect(legacyResult).toMatchObject({ failed: true, failureKind: 'preflight', reviewRequired: true });
  const [legacyEntry] = loadCDFComponents(db, sessionId, [legacy.component_id], { includeHeld: true });
  expect(Object.keys(legacyEntry!.entry.$properties)).toEqual(['label']);
  expect(loadCDFComponents(db, sessionId, [primary.component_id])[0]!.entry.$properties).toEqual({
    label: { $type: 'string', $category: 'content' },
    size: { $type: 'string', $category: 'content' },
  });
});
