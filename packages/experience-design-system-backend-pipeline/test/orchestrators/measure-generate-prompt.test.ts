import { describe, expect, it } from 'vitest';
import {
  measureGeneratePrompt,
  type MeasureGeneratePromptInput,
} from '../../src/orchestrators/run-generate-components-session/helpers/measure-generate-prompt.js';

const input = (overrides: Partial<MeasureGeneratePromptInput> = {}): MeasureGeneratePromptInput => ({
  prompt: 'p'.repeat(1100),
  rawComponentsInline: 'r'.repeat(100),
  props: [
    { name: 'title', type: 'string' },
    { name: 'tone', type: "'a' | 'b' | 'c'" },
  ],
  slotCount: 1,
  sourceRef: {
    component: 'Card',
    sourcePath: 'src/Card.tsx',
    content: 's'.repeat(200),
    siblingFiles: [{ path: 'src/Card.styles.ts', content: 'x'.repeat(50) }],
    truncatedSiblingCount: 2,
  },
  existingComponentsInline: 'c'.repeat(300),
  spaceInventoryIndexInline: 't'.repeat(40),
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
    // The framing and instructions are 1100 - (100 + 250 + 300 + 40 + 10) = 400, which is the biggest here.
    expect(sizes.largest_section).toBe('instructions_and_framing');
    expect(sizes.sections).toMatchObject({ component: 100, source: 250, existing_components: 300 });
  });

  it('finds the longest prop type, which is what inflates a prompt for a component that extends a big type', () => {
    const sizes = measureGeneratePrompt(
      input({
        props: [
          { name: 'sx', type: 'x'.repeat(5000) },
          { name: 'title', type: 'string' },
        ],
      }),
    );

    expect(sizes.component.longest_prop_type).toEqual({ name: 'sx', chars: 5000 });
    expect(sizes.source).toEqual({ main_chars: 200, sibling_files: 1, sibling_chars: 50, truncated_siblings: 2 });
  });

  it('keeps only numbers and names, never any of the text that went into the prompt', () => {
    const secret = 'SECRET-SOURCE-TEXT';
    const sizes = measureGeneratePrompt(
      input({
        prompt: `${secret} ${'p'.repeat(50)}`,
        rawComponentsInline: secret,
        sourceRef: { component: 'Card', sourcePath: 'src/Card.tsx', content: secret },
        spaceInventoryIndexInline: secret,
      }),
    );

    expect(JSON.stringify(sizes)).not.toContain(secret);
  });
});
