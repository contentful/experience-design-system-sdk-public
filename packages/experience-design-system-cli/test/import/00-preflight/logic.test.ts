import { expect, it } from 'vitest';
import { stepsFor } from '../../../src/tui/import/steps/00-preflight/logic.js';

it('has no component stage when only tokens are generated, since there are no components for them to run on', () => {
  const steps = stepsFor('tokens');
  for (const step of [
    'project',
    'path-validation',
    'component-extraction',
    'scope-gate',
    'generation',
    'review',
  ] as const) {
    expect(steps).not.toContain(step);
  }
});
