import { describe, it, expect } from 'vitest';
import { computeAutoRejectDecision } from '../../../src/tui/import/steps/09-review/helpers/auto-reject-decision.js';

describe('computeAutoRejectDecision — strict one-shot (T2)', () => {
  it('post-load, cycle, not yet fired → fire', () => {
    expect(computeAutoRejectDecision({ loading: false, autoRejectFired: false, hasCycle: true })).toBe('fire');
  });

  it('already fired + a NEW cycle appears (edit-induced) → skip (strict one-shot)', () => {
    expect(computeAutoRejectDecision({ loading: false, autoRejectFired: true, hasCycle: true })).toBe('skip');
  });
});
