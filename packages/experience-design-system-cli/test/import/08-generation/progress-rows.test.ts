import { expect, it } from 'vitest';
import { progressRows } from '../../../src/tui/import/steps/08-generation/logic.js';
import { lineState } from '../../../src/tui/import/shared/running-step/logic.js';
import type { GenerationProgress } from '../../../src/tui/import/steps/08-generation/types.js';

const progress = (components: GenerationProgress['components'], mapTokens: GenerationProgress['mapTokens'] = 'idle') =>
  ({ components, mapTokens, mapTokensEligible: null }) satisfies GenerationProgress;

// A component that fails does not stop the run, which only fails at the end. What must hold is that the screen never shows
// a run with failures as a success.
it('shows a finished run with failures as failed, not as generated', () => {
  const [row] = progressRows(progress({ done: 10, total: 10, current: 'Card', failed: 2 }), 'claude');

  expect(row).toMatchObject({ text: 'Generated 8 of 10 components, 2 failed' });
  expect(lineState(row!)).toBe('failed');
});

it('says how many finished components were reused from an earlier run', () => {
  const [all] = progressRows(progress({ done: 6, total: 6, current: 'Text', failed: 0, reused: 6 }), 'claude');
  const [some] = progressRows(progress({ done: 6, total: 6, current: 'Text', failed: 0, reused: 1 }), 'claude');
  const [none] = progressRows(progress({ done: 6, total: 6, current: 'Text', failed: 0 }), 'claude');

  expect(all).toMatchObject({ text: 'Generated 6 components, 6 reused from earlier runs', complete: true });
  expect(some).toMatchObject({ text: 'Generated 6 components, 1 reused from earlier runs' });
  expect(none).toMatchObject({ text: 'Generated 6 components' });
});
