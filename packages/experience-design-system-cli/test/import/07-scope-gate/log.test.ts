import { describe, expect, it } from 'vitest';
import { scopeGateLog } from '../../../src/tui/import/steps/07-scope-gate/log.js';
import type { ScopeComponent } from '../../../src/tui/import/steps/07-scope-gate/types.js';

const component = (
  componentId: string,
  name: string,
  source: string,
  aiDecision: ScopeComponent['aiDecision'],
): ScopeComponent => ({ componentId, name, source, aiDecision });

describe('scopeGateLog', () => {
  it('compares each decision with the AI suggestion for the same component', () => {
    const components = [
      component('button-primitive', 'Button', 'src/Button.tsx', 'accepted'),
      component('button-legacy', 'Button', 'src/legacy/Button.tsx', 'rejected'),
      component('card', 'Card', 'src/Card.tsx', 'accepted'),
    ];
    const { data } = scopeGateLog({
      components,
      tokenCount: 0,
      decisions: { accepted: ['button-legacy', 'card'], rejected: ['button-primitive'] },
    });
    expect(data).toMatchObject({
      accepted: 2,
      rejected: 1,
      accepted_although_ai_rejected: { count: 1, names: ['Button (src/legacy/Button.tsx)'] },
      not_accepted_although_ai_accepted: { count: 1, names: ['Button (src/Button.tsx)'] },
    });
  });

  it('lists one entry per component, telling same-name components apart by source and others by name', () => {
    const components = [
      component('button-primitive', 'Button', 'src/Button.tsx', 'rejected'),
      component('button-legacy', 'Button', 'src/legacy/Button.tsx', 'rejected'),
      component('card', 'Card', 'src/Card.tsx', 'rejected'),
    ];
    const { summary, data } = scopeGateLog({
      components,
      tokenCount: 0,
      decisions: { accepted: ['button-primitive', 'button-legacy', 'card'], rejected: [] },
    });
    expect(data['accepted_although_ai_rejected']).toEqual({
      count: 3,
      names: ['Button (src/Button.tsx)', 'Button (src/legacy/Button.tsx)', 'Card'],
    });
    expect(summary.some((line) => line.includes('more'))).toBe(false);
  });

  it('falls back to the id when the name and source do not tell two components apart', () => {
    const components = [
      component('button-a', 'Button', 'src/Button.tsx', 'rejected'),
      component('button-b', 'Button', 'src/Button.tsx', 'rejected'),
    ];
    const { data } = scopeGateLog({
      components,
      tokenCount: 0,
      decisions: { accepted: ['button-a', 'button-b'], rejected: [] },
    });
    expect(data['accepted_although_ai_rejected']).toEqual({
      count: 2,
      names: ['Button (button-a)', 'Button (button-b)'],
    });
  });
});
