import { describe, expect, it, vi } from 'vitest';
import type { AgentAuthStatus, RunGenerateComponentsSessionResponse } from '../../src/index.js';
import {
  runImportGeneration as runGeneration,
  type ImportGenerationDeps as GenerationDeps,
} from '../../src/orchestrators/run-import-generation/run-import-generation.js';
import type { ImportGenerationInput as GenerationInput } from '../../src/orchestrators/run-import-generation/types.js';

const input = (overrides: Partial<GenerationInput> = {}): GenerationInput => ({
  sessionId: 'extract-1',
  decisions: { accepted: ['Button', 'Card'], rejected: ['Helper'] },
  tokensPath: '/p/.contentful/tokens.json',
  tokenSessionId: 'tok-1',
  agent: 'claude',
  promptOverrides: [],
  ...overrides,
});

const generatedResponse = (
  overrides: Partial<RunGenerateComponentsSessionResponse> = {},
): RunGenerateComponentsSessionResponse => ({
  sessionId: 'extract-1',
  results: [
    {
      componentName: 'Button',
      classified: 1,
      excluded: 0,
      slots: 0,
      warnings: [],
      failed: false,
      renamedSlotsCount: 0,
    },
    {
      componentName: 'Card',
      classified: 1,
      excluded: 0,
      slots: 0,
      warnings: [],
      failed: false,
      renamedSlotsCount: 0,
    },
  ],
  allOk: true,
  renamedSlotsCount: 0,
  duplicateNames: [],
  droppedAllowedComponents: [],
  emptySession: false,
  ...overrides,
});

function fakes(overrides: Partial<GenerationDeps> = {}) {
  const calls: string[] = [];
  const deps: GenerationDeps = {
    checkAgentAuth: vi.fn(async (): Promise<AgentAuthStatus> => {
      calls.push('auth');
      return 'ok';
    }),
    saveDecisions: vi.fn(async () => {
      calls.push('save');
    }),
    exploreModels: vi.fn(async () => {
      calls.push('models');
      return { explored: 0, held: 0, saved: 0, warnings: [], promptChars: [] };
    }),
    runGenerate: vi.fn(async () => {
      calls.push('generate');
      return generatedResponse();
    }) as GenerationDeps['runGenerate'],
    prepareMapTokens: vi.fn(async () => {
      calls.push('prepare-map');
      return { eligible: true, mappablePropCount: 2, rawTokenCount: 3 };
    }),
    runMapTokens: vi.fn(async () => {
      calls.push('map');
      return {
        type: 'applied',
        sessionId: 'extract-1',
        applied: 2,
        warnings: [],
        stepId: 1,
      } as never;
    }) as GenerationDeps['runMapTokens'],
    ...overrides,
  };
  return { deps, calls };
}

describe('runGeneration', () => {
  describe('a normal run', () => {
    it('saves, auths, names models, generates, prepares then maps tokens, in that order', async () => {
      const { deps, calls } = fakes();
      const result = await runGeneration(input(), () => {}, deps);
      expect(calls).toEqual(['save', 'auth', 'models', 'generate', 'prepare-map', 'map']);
      expect(result).toEqual({
        ok: true,
        generation: {
          route: 'review',
          sessionId: 'extract-1',
          acceptedCount: 2,
          generatedCount: 2,
          mapTokensEligible: true,
        },
      });
    });

    it('passes the decisions to the save', async () => {
      const { deps } = fakes();
      await runGeneration(input(), () => {}, deps);
      expect(deps.saveDecisions).toHaveBeenCalledWith({
        sessionId: 'extract-1',
        decisions: { accepted: ['Button', 'Card'], rejected: ['Helper'] },
      });
    });

    it('generates exactly the components accepted at the scope gate', async () => {
      const { deps } = fakes();
      await runGeneration(input(), () => {}, deps);
      expect(deps.runGenerate).toHaveBeenCalledWith(expect.objectContaining({ acceptedIds: ['Button', 'Card'] }));
    });
  });

  describe('model naming', () => {
    it('reports models only when some were explored or held', async () => {
      const quiet = fakes();
      const quietSeen: unknown[] = [];
      await runGeneration(input(), (progress) => quietSeen.push(progress), quiet.deps);
      expect(quietSeen.some((progress) => (progress as { kind: string }).kind === 'models')).toBe(false);

      const busy = fakes({
        exploreModels: vi.fn(async () => ({
          explored: 1,
          held: 1,
          saved: 0,
          warnings: ['Card.media: held'],
          promptChars: [900],
        })),
      });
      const seen: unknown[] = [];
      await runGeneration(input(), (progress) => seen.push(progress), busy.deps);
      expect(seen).toContainEqual({
        kind: 'models',
        event: { kind: 'done', explored: 1, held: 1, saved: 0, warnings: ['Card.media: held'], promptChars: [900] },
      });
    });

    it('stops before generation when naming throws', async () => {
      const { deps, calls } = fakes({
        exploreModels: vi.fn(async () => {
          throw new Error('database locked');
        }),
      });
      expect(await runGeneration(input(), () => {}, deps)).toMatchObject({
        ok: false,
        step: 'name models',
        message: 'database locked',
      });
      expect(calls).not.toContain('generate');
    });
  });

  describe('the agent check', () => {
    it('happens after the decisions are saved and before anything uses the agent', async () => {
      const { deps, calls } = fakes();
      await runGeneration(input(), () => {}, deps);
      expect(calls.indexOf('save')).toBeLessThan(calls.indexOf('auth'));
      expect(calls.indexOf('auth')).toBeLessThan(calls.indexOf('generate'));
    });

    it('checks the agent that was chosen', async () => {
      const { deps } = fakes();
      await runGeneration(input({ agent: 'codex' }), () => {}, deps);
      expect(deps.checkAgentAuth).toHaveBeenCalledWith('codex');
    });

    it.each([
      ['not-found', /not found/],
      ['unauthenticated', /is not authenticated/],
    ] as const)('stops with a clear message when the agent is %s', async (status, message) => {
      const { deps, calls } = fakes({ checkAgentAuth: vi.fn(async (): Promise<AgentAuthStatus> => status) });
      const result = await runGeneration(input(), () => {}, deps);
      expect(result).toMatchObject({ ok: false, step: 'claude auth check', authStatus: status });
      expect(!result.ok && result.message).toMatch(message);
      expect(calls).toEqual(['save']);
    });

    it('still saves the decisions when the agent check fails', async () => {
      const { deps } = fakes({ checkAgentAuth: vi.fn(async (): Promise<AgentAuthStatus> => 'unauthenticated') });
      await runGeneration(input(), () => {}, deps);
      expect(deps.saveDecisions).toHaveBeenCalledTimes(1);
    });

    it('is not needed when nothing was accepted', async () => {
      const { deps } = fakes();
      await runGeneration(input({ decisions: { accepted: [], rejected: ['Button'] } }), () => {}, deps);
      expect(deps.checkAgentAuth).not.toHaveBeenCalled();
    });
  });

  describe('nothing accepted', () => {
    const nothing = (): GenerationInput => input({ decisions: { accepted: [], rejected: ['Button', 'Card'] } });

    it('saves the decisions and stops with a message that no components were selected', async () => {
      const { deps, calls } = fakes();
      const result = await runGeneration(nothing(), () => {}, deps);
      expect(calls).toEqual(['save']);
      expect(result).toEqual({
        ok: false,
        step: 'generate components',
        message: 'No components were selected, so nothing was generated.',
      });
    });

    it('does not generate or map tokens', async () => {
      const { deps } = fakes();
      await runGeneration(nothing(), () => {}, deps);
      expect(deps.runGenerate).not.toHaveBeenCalled();
      expect(deps.prepareMapTokens).not.toHaveBeenCalled();
      expect(deps.runMapTokens).not.toHaveBeenCalled();
    });

    it('stops with a message when none of the selected components are in the session', async () => {
      const { deps } = fakes({
        runGenerate: vi.fn(async () =>
          generatedResponse({ results: [], emptySession: true }),
        ) as GenerationDeps['runGenerate'],
      });
      const result = await runGeneration(input(), () => {}, deps);
      expect(result).toEqual({
        ok: false,
        step: 'generate components',
        message: 'None of the selected components are in this session, so nothing was generated.',
      });
      expect(deps.prepareMapTokens).not.toHaveBeenCalled();
    });
  });

  describe('token mapping', () => {
    it('is skipped when there is nothing to map, and the stage still succeeds', async () => {
      const { deps, calls } = fakes({
        prepareMapTokens: vi.fn(async () => ({ eligible: false, mappablePropCount: 0, rawTokenCount: 3 })),
      });
      const result = await runGeneration(input(), () => {}, deps);
      expect(calls).not.toContain('map');
      expect(result).toMatchObject({ ok: true, generation: { mapTokensEligible: false } });
    });

    it('reports a failed mapping as an error, keeping what generation did', async () => {
      const { deps } = fakes({
        runMapTokens: vi.fn(async () => {
          throw new Error('agent crashed');
        }) as GenerationDeps['runMapTokens'],
      });
      const result = await runGeneration(input(), () => {}, deps);
      expect(result).toEqual({ ok: false, step: 'map tokens', message: 'agent crashed' });
      expect(deps.runGenerate).toHaveBeenCalledTimes(1);
    });

    it('reports a problem preparing the tokens as a map tokens error, with its message', async () => {
      const { deps } = fakes({
        prepareMapTokens: vi.fn(async () => {
          throw new Error('file not found: /p/tokens.json (from tokens)');
        }),
      });
      expect(await runGeneration(input(), () => {}, deps)).toEqual({
        ok: false,
        step: 'map tokens',
        message: 'file not found: /p/tokens.json (from tokens)',
      });
    });
  });

  describe('failures', () => {
    it.each([1, 2])('continues to review when %i components exhaust preflight retries', async (failedCount) => {
      const issue = { componentName: 'Button', error: 'Slot "invented" does not exist.' };
      const response = generatedResponse();
      response.allOk = false;
      response.results[0] = {
        ...response.results[0]!,
        ...issue,
        failed: true,
        failureKind: 'preflight',
        reviewRequired: true,
      };
      if (failedCount === 2) {
        response.results[1] = {
          ...response.results[1]!,
          failed: true,
          failureKind: 'preflight',
          reviewRequired: true,
          error: 'Invalid classification',
        };
      }
      const { deps } = fakes({ runGenerate: vi.fn(async () => response) });
      const result = await runGeneration(input(), () => {}, deps);
      expect(result).toMatchObject({
        ok: true,
        generation: {
          route: 'review',
          generatedCount: 2,
          generationIssues: [
            issue,
            ...(failedCount === 2 ? [{ componentName: 'Card', error: 'Invalid classification' }] : []),
          ],
        },
      });
      expect(deps.runMapTokens).toHaveBeenCalledTimes(1);
    });

    it('continues to review when a component is held after its agent failed and a sibling generated', async () => {
      const response = generatedResponse({ allOk: false });
      response.results[0] = {
        ...response.results[0]!,
        failed: true,
        reviewRequired: true,
        error: 'timed out after 5 minutes',
      };
      const { deps } = fakes({ runGenerate: vi.fn(async () => response) });
      expect(await runGeneration(input(), () => {}, deps)).toMatchObject({
        ok: true,
        generation: {
          route: 'review',
          generationIssues: [{ componentName: 'Button', error: 'timed out after 5 minutes' }],
        },
      });
    });

    it('stops at a failed save without generating or mapping', async () => {
      const { deps, calls } = fakes({
        saveDecisions: vi.fn(async () => {
          throw new Error('database is locked');
        }),
      });
      expect(await runGeneration(input(), () => {}, deps)).toEqual({
        ok: false,
        step: 'save decisions',
        message: 'database is locked',
      });
      expect(calls).toEqual([]);
    });

    it('reports a failed generation with the orchestrator error, and does not map tokens', async () => {
      const { deps } = fakes({
        runGenerate: vi.fn(async () =>
          generatedResponse({
            allOk: false,
            results: [
              {
                componentName: 'Button',
                classified: 0,
                excluded: 0,
                slots: 0,
                warnings: [],
                failed: true,
                error: 'agent timed out',
                renamedSlotsCount: 0,
              },
            ],
          }),
        ) as GenerationDeps['runGenerate'],
      });
      expect(await runGeneration(input(), () => {}, deps)).toEqual({
        ok: false,
        step: 'generate components',
        message: 'agent timed out',
      });
      expect(deps.prepareMapTokens).not.toHaveBeenCalled();
    });

    it('reports a thrown error from the orchestrator', async () => {
      const { deps } = fakes({
        runGenerate: vi.fn(async () => {
          throw new Error('db locked');
        }) as GenerationDeps['runGenerate'],
      });
      expect(await runGeneration(input(), () => {}, deps)).toEqual({
        ok: false,
        step: 'generate components',
        message: 'db locked',
      });
    });
  });

  it('forwards structured component and token mapping events without display text', async () => {
    const events: unknown[] = [];
    const event = {
      kind: 'component:preflight-failed' as const,
      index: 0,
      total: 2,
      name: 'Button',
      attempt: 1,
      maxAttempts: 2,
      error: 'Unknown slot',
    };
    const { deps } = fakes({
      runGenerate: vi.fn(async (req) => {
        req.onProgress?.(event);
        return generatedResponse();
      }),
    });
    await runGeneration(input(), (progress) => events.push(progress), deps);
    expect(events).toEqual([
      { kind: 'components', event },
      { kind: 'map-tokens', eligible: true, state: 'running' },
      { kind: 'map-tokens', eligible: true, state: 'complete' },
    ]);
  });
});
