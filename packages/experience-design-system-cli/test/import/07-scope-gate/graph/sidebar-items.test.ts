import { describe, expect, it } from 'vitest';
import { sidebarItems } from '../../../../src/tui/import/steps/07-scope-gate/graph/index.js';
import type { ScopeComponent } from '../../../../src/tui/import/steps/07-scope-gate/types.js';

const component = (componentId: string, name: string, source: string): ScopeComponent => ({
  componentId,
  name,
  source,
});

describe('sidebarItems', () => {
  it('labels same-name components by their source relative to the project', () => {
    const items = sidebarItems(
      [
        component('button-primitive', 'Button', '/work/app/src/Button.tsx'),
        component('button-legacy', 'Button', '/work/app/src/legacy/Button.tsx'),
        component('card', 'Card', '/work/app/src/Card.tsx'),
      ],
      '/work/app',
    );
    expect(items.map(({ key, label }) => ({ key, label }))).toEqual([
      { key: 'button-primitive', label: 'Button (src/Button.tsx)' },
      { key: 'button-legacy', label: 'Button (src/legacy/Button.tsx)' },
      { key: 'card', label: 'Card' },
    ]);
  });
});
