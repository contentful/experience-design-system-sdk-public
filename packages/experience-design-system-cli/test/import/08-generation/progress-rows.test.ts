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

const models = (overrides: Partial<NonNullable<GenerationProgress['models']>>) => ({
  ...progress(null),
  models: {
    done: 3,
    total: 3,
    current: 'Card',
    explored: 0,
    held: 0,
    saved: 0,
    warnings: [],
    finished: true,
    ...overrides,
  },
});

it('shows the model row only when an accepted input offers a model', () => {
  expect(progressRows(progress(null), 'claude')).toHaveLength(1);
  const running = progressRows(models({ done: 1, current: 'Hero', explored: 1, finished: false }), 'claude');
  expect(running).toHaveLength(2);
  expect(running[0]).toMatchObject({ text: 'Naming models: Hero', progress: { done: 1, total: 3 } });
  const [named] = progressRows(models({ explored: 4, saved: 1 }), 'claude');
  expect(named).toMatchObject({ text: 'Named models for 4 inputs, 1 input named earlier', complete: true });
  expect(lineState(named!)).toBe('done');
});

it('shows held inputs and the first reason as a warning', () => {
  const [held] = progressRows(
    models({
      explored: 3,
      held: 2,
      warnings: ['Card: models held without names: timed-out', 'Hero.cta: model skipped: stale'],
    }),
    'claude',
  );
  expect(held).toMatchObject({
    text: 'Named models for 3 inputs, 2 inputs held without names: Card: models held without names: timed-out (1 more in the log)',
  });
  expect(lineState(held!)).toBe('warning');
});

it('shows unavailable source as a warning, not as named', () => {
  const [row] = progressRows(
    models({ done: 0, total: 0, held: 2, warnings: ['Models not named: captured source unavailable (missing)'] }),
    'claude',
  );
  expect(row).toMatchObject({
    text: '2 inputs held without names: Models not named: captured source unavailable (missing)',
  });
  expect(lineState(row!)).toBe('warning');
});

it('says how many times a parent waited for a child', () => {
  const [one] = progressRows(progress({ done: 6, total: 6, current: 'Text', failed: 0, waits: 1 }), 'claude');
  const [two] = progressRows(
    progress({ done: 6, total: 6, current: 'Text', failed: 0, waits: 2, reused: 1 }),
    'claude',
  );

  expect(one).toMatchObject({ text: 'Generated 6 components, 1 wait for a child' });
  expect(two).toMatchObject({ text: 'Generated 6 components, 1 reused from earlier runs, 2 waits for a child' });
});

it('says how many parents were rerun for a forwarded prop and how many still differ', () => {
  const [row] = progressRows(
    progress({ done: 6, total: 6, current: 'Text', failed: 0, forwardReruns: 2, forwardWarnings: 1 }),
    'claude',
  );

  expect(row).toMatchObject({
    text: 'Generated 6 components, 2 reruns for a forwarded prop, 1 forwarded prop differs from the child',
  });
});
