import { describe, expect, it } from 'vitest';
import { resolveKey, type GateContext } from '../../../../../src/tui/import/steps/07-scope-gate/keymap.js';

describe('scope gate token column', () => {
  // The token column only shows tokens. A stray accept or reject key pressed while it has focus must not decide anything.
  it('is read only: decisions are ignored while it has focus', () => {
    const ctx: GateContext = {
      focusedColumn: 'tokens',
      singleColumn: false,
      hasCycles: false,
      hasFlagReasons: false,
      jumpFilterActive: false,
      searchActive: false,
      focusedListEmpty: false,
      lineageOpen: false,
    };
    for (const input of ['a', 'r', 'i']) expect(resolveKey('main', { input }, ctx)).toEqual({ type: 'none' });
    expect(resolveKey('main', { input: '', return: true }, ctx)).toEqual({ type: 'none' });
    expect(resolveKey('main', { input: '', downArrow: true }, ctx)).toEqual({ type: 'move', delta: 1 });
    expect(resolveKey('main', { input: '', tab: true }, ctx)).toEqual({ type: 'switch-column', delta: 1 });
  });
});
