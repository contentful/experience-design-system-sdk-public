import { describe, expect, it } from 'vitest';
import { parseSelectToolCalls } from '../../src/agents/parsers/parse-select-tool-calls.js';

describe('parseSelectToolCalls', () => {
  it('keeps the component id the agent decided on', () => {
    const { calls } = parseSelectToolCalls(
      '{"tool":"reject_component","id":"a1","name":"FormsButton","reason":"renders nothing","confidence":4}',
    );
    expect(calls).toEqual([
      { tool: 'reject_component', id: 'a1', name: 'FormsButton', reason: 'renders nothing', confidence: 4 },
    ]);
  });

  it('drops an id that is not a nonempty string', () => {
    const { calls } = parseSelectToolCalls(
      '{"tool":"select_component","id":7,"name":"Card"}\n{"tool":"select_component","id":"","name":"Hero"}',
    );
    expect(calls).toEqual([
      { tool: 'select_component', name: 'Card' },
      { tool: 'select_component', name: 'Hero' },
    ]);
  });
});
