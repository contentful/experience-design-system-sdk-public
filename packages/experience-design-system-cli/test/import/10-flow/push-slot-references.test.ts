import { describe, expect, it, vi } from 'vitest';
import { buildCDF, type CDFComponentEntry } from '@contentful/experience-design-system-types';
import { runPush, type PushDeps } from '../../../src/tui/import/steps/10-flow/flow/push.js';

const entry = (allowed?: string[]): CDFComponentEntry => ({
  $type: 'component',
  $properties: {},
  ...(allowed ? { $slots: { children: allowed.length ? { $allowedComponents: allowed } : {} } } : {}),
});

function push(unresolved: Array<{ name: string }>) {
  const createClient = vi.fn(() => {
    throw new Error('apply reached');
  });
  const deps = {
    createClient,
    updateRun: vi.fn(),
    log: vi.fn(),
    warn: vi.fn(),
    verboseErrors: false,
    loadUnresolvedSlotChildren: vi.fn(() =>
      unresolved.map(({ name }) => ({ componentId: 'card-id', key: 'Card', slotName: 'children', name })),
    ),
  } as unknown as PushDeps;
  const cdf = buildCDF(
    [
      { key: 'Card', entry: entry([]) },
      { key: 'Button', entry: entry() },
    ],
    [],
  )!;
  return {
    createClient,
    deps,
    result: runPush(
      {
        state: { credentialsSkipped: false, lastRunId: null },
        extractSessionId: 'session',
        cdf,
        spaceId: 'space',
        environmentId: 'master',
        cmaToken: 'token',
        host: 'api.contentful.com',
        acknowledgeBreakingChanges: false,
      },
      deps,
      () => {},
    ),
  };
}

describe('push slot reference gate', () => {
  it('refuses a push whose review slot child names no component', async () => {
    const { result, createClient } = push([{ name: 'Buton' }]);
    const patch = await result;
    expect(patch).toMatchObject({ step: 'error', errorStep: 'apply' });
    expect(patch.errorMessage).toContain('Unresolved $allowedComponents reference(s): Buton');
    expect(createClient).not.toHaveBeenCalled();
  });

  it('lets a push with only resolved slot children reach the apply', async () => {
    const { result, createClient } = push([]);
    await result;
    expect(createClient).toHaveBeenCalled();
  });
});
