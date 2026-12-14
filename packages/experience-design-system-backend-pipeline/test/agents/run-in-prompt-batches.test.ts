import { describe, expect, it } from 'vitest';
import { isPromptTooLong, runInPromptBatches } from '../../src/agents/helpers/run-in-prompt-batches.js';
import type { AgentRunResult } from '../../src/agents/types/agent-run.js';

function run(overrides: Partial<AgentRunResult> = {}): AgentRunResult {
  return {
    exitCode: 0,
    stdout: 'ok',
    stderr: '',
    timedOut: false,
    ...overrides,
  };
}

const tooLong = run({ exitCode: 1, stdout: 'Prompt is too long' });
// Each item is 10 characters, so a batch of n items is 10n characters.
const buildPrompt = async (items: string[]) => items.join('');
const items = ['0000000000', '1111111111', '2222222222', '3333333333'];

describe('runInPromptBatches', () => {
  it('keeps every item in one call when the prompt fits the budget', async () => {
    const prompts: string[] = [];
    const batches = await runInPromptBatches({
      items,
      buildPrompt,
      invoke: async (prompt) => (prompts.push(prompt), run()),
      maxChars: 1000,
    });

    expect(batches.map((batch) => batch.items)).toEqual([items]);
    expect(prompts).toHaveLength(1);
  });

  it('splits an over-budget prompt into batches that cover every item once, in order', async () => {
    const batches = await runInPromptBatches({
      items,
      buildPrompt,
      invoke: async () => run(),
      maxChars: 20,
    });

    expect(batches.map((batch) => batch.items)).toEqual([
      [items[0], items[1]],
      [items[2], items[3]],
    ]);
  });

  it('splits and retries when the agent rejects a prompt as too long, without calling it again for the whole batch', async () => {
    const sizes: number[] = [];
    const batches = await runInPromptBatches({
      items,
      buildPrompt,
      invoke: async (prompt) => {
        sizes.push(prompt.length);
        return prompt.length > 20 ? tooLong : run();
      },
      maxChars: 1000,
    });

    expect(sizes).toEqual([40, 20, 20]);
    expect(batches.map((batch) => batch.items)).toEqual([
      [items[0], items[1]],
      [items[2], items[3]],
    ]);
  });

  it('returns the failure for a single item that is too long instead of splitting forever', async () => {
    const batches = await runInPromptBatches({
      items: [items[0]!],
      buildPrompt,
      invoke: async () => tooLong,
      maxChars: 5,
    });

    expect(batches).toEqual([{ items: [items[0]], result: tooLong }]);
  });
});

describe('isPromptTooLong', () => {
  it('matches a short refusal even when the agent exited 0', () => {
    expect(isPromptTooLong(run({ stdout: 'Prompt is too long' }))).toBe(true);
  });

  it('does not match a successful run that merely mentions the phrase in real output', () => {
    expect(
      isPromptTooLong(
        run({
          stdout: `${'{"tool":"select_component"}\n'.repeat(30)} prompt is too long`,
        }),
      ),
    ).toBe(false);
  });

  it('does not match a timeout', () => {
    expect(isPromptTooLong(run({ timedOut: true, exitCode: 1, stderr: 'prompt is too long' }))).toBe(false);
  });
});
