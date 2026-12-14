import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportGenerationResult } from '@contentful/experience-design-system-backend-pipeline';
import { runGeneration } from '../../../src/tui/import/steps/08-generation/run.js';
import type { GenerationInput } from '../../../src/tui/import/steps/08-generation/types.js';

const backend = vi.hoisted(() => ({ runImportGeneration: vi.fn() }));
vi.mock('@contentful/experience-design-system-backend-pipeline', async (load) => ({
  ...(await load<typeof import('@contentful/experience-design-system-backend-pipeline')>()),
  ...backend,
}));

const input: GenerationInput = {
  sessionId: 'extract-1',
  decisions: { accepted: ['Button', 'Card'], rejected: [] },
  cachedNames: Promise.resolve([]),
  tokensPath: '',
  tokenSessionId: null,
  existingEntitiesPath: null,
  agent: 'claude',
  promptOverrides: [],
  noCache: true,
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
});
