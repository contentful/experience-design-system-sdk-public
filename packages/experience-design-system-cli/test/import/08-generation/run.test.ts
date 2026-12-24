import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportGenerationResult } from '@contentful/experience-design-system-backend-pipeline';
import { runGeneration } from '../../../src/tui/import/steps/08-generation/run.js';
import type { GenerationInput, GenerationProgress } from '../../../src/tui/import/steps/08-generation/types.js';

const backend = vi.hoisted(() => ({ runImportGeneration: vi.fn() }));
vi.mock('@contentful/experience-design-system-backend-pipeline', async (load) => ({
  ...(await load<typeof import('@contentful/experience-design-system-backend-pipeline')>()),
  ...backend,
}));

const input: GenerationInput = {
  sessionId: 'extract-1',
  decisions: { accepted: ['Button', 'Card'], rejected: [] },
  tokensPath: '',
  tokenSessionId: null,
  agent: 'claude',
  promptOverrides: [],
  hasTokens: false,
};
const success: ImportGenerationResult = {
  ok: true,
  generation: {
    route: 'review',
    sessionId: 'extract-1',
    acceptedCount: 2,
    generatedCount: 1,
    mapTokensEligible: false,
    generationIssues: [{ componentName: 'Button', error: 'Unknown slot' }],
  },
};

describe('generation UI adapter', () => {
  beforeEach(() => {
    backend.runImportGeneration.mockReset();
  });

  it('passes inputs and preserves the backend continuation outcome and warnings', async () => {
    backend.runImportGeneration.mockResolvedValue(success);
    expect(await runGeneration(input, () => {})).toBe(success);
    expect(backend.runImportGeneration).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'extract-1',
        decisions: input.decisions,
      }),
      expect.any(Function),
    );
  });

  it('preserves operational errors from the backend', async () => {
    const error = { ok: false, step: 'generate components', message: 'Agent timed out' };
    backend.runImportGeneration.mockResolvedValue(error);
    expect(await runGeneration(input, () => {})).toBe(error);
  });

  it('counts the components whose reply was reused', async () => {
    const seen: GenerationProgress[] = [];
    backend.runImportGeneration.mockImplementation(async (_request, onProgress) => {
      const completed = { kind: 'component:completed', total: 2, classified: 1, excluded: 0, slots: 0, warnings: [] };
      onProgress({ kind: 'components', event: { ...completed, index: 0, name: 'Button', reused: true } });
      onProgress({ kind: 'components', event: { ...completed, index: 1, name: 'Card', reused: false } });
      return success;
    });

    await runGeneration(input, (progress) => seen.push(progress));

    expect(seen.at(-1)?.components).toMatchObject({ done: 2, total: 2, reused: 1 });
  });

  it('follows model naming from start to its held count', async () => {
    const seen: GenerationProgress[] = [];
    backend.runImportGeneration.mockImplementation(async (_request, onProgress) => {
      onProgress({ kind: 'models', event: { kind: 'started', total: 2 } });
      onProgress({
        kind: 'models',
        event: { kind: 'component', done: 1, total: 2, name: 'Hero', explored: 1, held: 0 },
      });
      onProgress({ kind: 'models', event: { kind: 'done', explored: 1, held: 1, saved: 0, warnings: ['Card: held'] } });
      return success;
    });

    await runGeneration(input, (progress) => seen.push(progress));

    expect(seen.map((progress) => progress.models)).toEqual([
      { done: 0, total: 2, current: '', explored: 0, held: 0, saved: 0, warnings: [], finished: false },
      { done: 1, total: 2, current: 'Hero', explored: 1, held: 0, saved: 0, warnings: [], finished: false },
      { done: 2, total: 2, current: 'Hero', explored: 1, held: 1, saved: 0, warnings: ['Card: held'], finished: true },
    ]);
  });

  it('counts each suspension of a parent once, not its resume or a cycle answer', async () => {
    const seen: GenerationProgress[] = [];
    backend.runImportGeneration.mockImplementation(async (_request, onProgress) => {
      const waiting = { kind: 'component:waiting', index: 1, total: 2, name: 'Card', childId: 'button' };
      for (const state of ['suspended', 'resumed', 'cycle', 'suspended'])
        onProgress({ kind: 'components', event: { ...waiting, state } });
      return success;
    });

    await runGeneration(input, (progress) => seen.push(progress));

    expect(seen.at(-1)?.components).toMatchObject({ done: 0, waits: 2, current: 'Card: waiting for a child' });
  });

  it('counts forwarded prop reruns and the warnings left after them', async () => {
    const seen: GenerationProgress[] = [];
    backend.runImportGeneration.mockImplementation(async (_request, onProgress) => {
      const mismatch = { kind: 'component:forward-mismatch', name: 'Alert', message: 'Alert.iconName → Icon.name' };
      for (const state of ['rerun', 'rerun', 'warning'])
        onProgress({ kind: 'components', event: { ...mismatch, state } });
      return success;
    });

    await runGeneration(input, (progress) => seen.push(progress));

    expect(seen.at(-1)?.components).toMatchObject({ forwardReruns: 2, forwardWarnings: 1 });
  });

  it('stops counting a held parent as needing review once its rerun is accepted', async () => {
    const seen: GenerationProgress[] = [];
    backend.runImportGeneration.mockImplementation(async (_request, onProgress) => {
      onProgress({
        kind: 'components',
        event: { kind: 'component:review-required', index: 0, total: 1, name: 'Alert', error: 'x' },
      });
      onProgress({ kind: 'components', event: { kind: 'component:review-cleared', name: 'Alert' } });
      return success;
    });

    await runGeneration(input, (progress) => seen.push(progress));

    expect(seen.at(-1)?.components).toMatchObject({ done: 1, needsReview: 0 });
  });
});
