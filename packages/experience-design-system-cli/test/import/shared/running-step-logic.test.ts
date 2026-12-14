import { expect, it } from 'vitest';
import { lineState } from '../../../src/tui/import/shared/running-step/logic.js';

// A row that ended badly must never look like it is still running or like it worked.
it('never shows a failed row as running or a warning as done', () => {
  expect(lineState({ text: 'x', complete: false, state: 'failed' })).toBe('failed');
  expect(lineState({ text: 'x', complete: true, state: 'warning' })).toBe('warning');
});
