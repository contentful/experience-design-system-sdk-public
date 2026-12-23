import { describe, expect, it } from 'vitest';
import {
  measureGeneratePrompt,
  type MeasureGeneratePromptInput,
} from '../../src/orchestrators/run-generate-components-session/helpers/measure-generate-prompt.js';

const input = (overrides: Partial<MeasureGeneratePromptInput> = {}): MeasureGeneratePromptInput => ({
  prompt: 'p'.repeat(1100),
  componentKeysInline: 'k'.repeat(100),
  readToolUsageInline: 'u'.repeat(300),
  props: [
    { name: 'title', type: 'string' },
    { name: 'tone', type: "'a' | 'b' | 'c'" },
  ],
  slotCount: 1,
  componentAllowlistInline: 'a'.repeat(10),
  tokensInline: undefined,
  tokenMapInline: undefined,
  space: { components: 500, tokens: 5000 },
  ...overrides,
});

describe('measureGeneratePrompt', () => {
  it('accounts for every character of the prompt and names the largest input', () => {
    const sizes = measureGeneratePrompt(input());

    expect(Object.values(sizes.sections).reduce((sum, chars) => sum + chars, 0)).toBe(1100);
    expect(sizes.prompt_chars).toBe(1100);
    expect(sizes.largest_section).toBe('instructions_and_framing');
    expect(sizes.sections).toMatchObject({ component_keys: 100, read_tool: 300, allowlist: 10 });
  });

  it('finds the longest prop type of the component it measures', () => {
    const sizes = measureGeneratePrompt(
      input({
        props: [
          { name: 'sx', type: 'x'.repeat(5000) },
          { name: 'title', type: 'string' },
        ],
      }),
    );

    expect(sizes.component.longest_prop_type).toEqual({ name: 'sx', chars: 5000 });
  });

  it('keeps only numbers and names, never any of the text that went into the prompt', () => {
    const secret = 'SECRET-SOURCE-TEXT';
    const sizes = measureGeneratePrompt(
      input({ prompt: `${secret} ${'p'.repeat(50)}`, componentKeysInline: secret, readToolUsageInline: secret }),
    );

    expect(JSON.stringify(sizes)).not.toContain(secret);
  });
});
