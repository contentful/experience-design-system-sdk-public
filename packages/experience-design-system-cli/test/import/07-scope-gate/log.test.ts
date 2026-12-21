import { describe, expect, it } from 'vitest';
import { scopeGateLog } from '../../../src/tui/import/steps/07-scope-gate/log.js';
import type { ScopeComponent } from '../../../src/tui/import/steps/07-scope-gate/types.js';

const component = (componentId: string, name: string, aiDecision: ScopeComponent['aiDecision']): ScopeComponent => ({
  componentId,
  name,
  aiDecision,
});

describe('scopeGateLog', () => {
  it('compares each decision with the AI suggestion for the same component and reports names', () => {
    const components = [
      component('button-primitive', 'Button', 'accepted'),
      component('button-legacy', 'Button', 'rejected'),
      component('card', 'Card', 'accepted'),
    ];
    const { data } = scopeGateLog({
      components,
      tokenCount: 0,
      decisions: { accepted: ['button-legacy', 'card'], rejected: ['button-primitive'] },
    });
    expect(data).toMatchObject({
      accepted: 2,
      rejected: 1,
      accepted_although_ai_rejected: { count: 1, names: ['Button'] },
      not_accepted_although_ai_accepted: { count: 1, names: ['Button'] },
    });
  });
});
