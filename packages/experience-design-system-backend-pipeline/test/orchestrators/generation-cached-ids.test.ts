import { afterEach, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import {
  getOrCreateSession,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { runOneGenerateComponent } from '../../src/orchestrators/run-generate-components-session/helpers/run-one-generate-component.js';
import type { AgentInvoker } from '../../src/agents/types/invoker.js';

vi.mock('../../src/agents/prompts/build-prompt.js', () => ({ buildPrompt: vi.fn(async () => 'Generate Button') }));

let db: DatabaseSync | undefined;
afterEach(() => db?.close());

it('skips only the cached one of two components that share a name, and generates the other', async () => {
  db = openPipelineDb(':memory:');
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  storeRawComponents(
    db,
    sessionId,
    ['src/Button.tsx', 'src/legacy/Button.tsx'].map((source) => ({
      name: 'Button',
      source,
      framework: 'react' as const,
      props: [{ name: 'label', type: 'string', required: false }],
      slots: [],
    })),
  );
  const components = loadRawComponents(db, sessionId);
  const cached = components.find((component) => component.source === 'src/Button.tsx')!;
  const uncached = components.find((component) => component.source === 'src/legacy/Button.tsx')!;
  const invoke = vi.fn<AgentInvoker['invoke']>().mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({ tool: 'classify_prop', prop: 'label', cdf_type: 'string', cdf_category: 'content' }),
    stderr: '',
    timedOut: false,
  });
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
        noCache: false,
        skillPathOverride: undefined,
        skillContentOverride: undefined,
        promptHash: 'example-prompt',
        existingContentfulEntities: undefined,
        spaceInventory: undefined,
        precomputedCachedIds: new Set([cached.component_id]),
        allowedComponentNames: new Set(['Button']),
        onProgress: undefined,
      },
      component,
      0,
      2,
    );

  expect(await run(cached)).toMatchObject({ cached: true });
  expect(invoke).not.toHaveBeenCalled();

  expect(await run(uncached)).toMatchObject({ cached: false });
  expect(invoke).toHaveBeenCalled();
});
