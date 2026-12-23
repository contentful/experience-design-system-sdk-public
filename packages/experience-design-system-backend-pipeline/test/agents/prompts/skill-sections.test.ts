import { describe, expect, it } from 'vitest';
import { buildPrompt } from '../../../src/agents/prompts/build-prompt.js';
import type { PromptOptions } from '../../../src/agents/types/prompts.js';

const CORE = [
  '## Resolving complex types',
  '## Nested object props',
  '## Slots',
  '## Resolving `token_kind`',
  '## Finding evidence',
];
const SPACE = '## Existing entities in the target space';

const keyed: Partial<PromptOptions> = {
  componentKeysInline: JSON.stringify([{ id: 'c1', key: 'Card', file: 'src/Card.tsx' }]),
  componentName: 'Card',
  readToolCommand: 'node /eds/read.mjs',
  readToolUsageInline: 'READ component COMPONENT_ID: read one component by id.',
};

const build = (overrides: Partial<PromptOptions>) =>
  buildPrompt({ skill: 'components', mode: 'autonomous', outDir: '/tmp/out', ...keyed, ...overrides });

describe('generation skill sections', () => {
  it('keeps every rule section and leaves out the space section when no space is connected', async () => {
    const prompt = await build({});

    for (const heading of CORE) expect(prompt).toContain(heading);
    expect(prompt).not.toContain(SPACE);
    expect(prompt).toContain('## Decision tree');
    expect(prompt).not.toContain('<!--');
  });

  it('includes the space section only when the space has entities', async () => {
    expect(await build({ space: { components: 3, tokens: 0 } })).toContain(SPACE);
    expect(await build({ space: { components: 0, tokens: 2 } })).toContain(SPACE);
    expect(await build({ space: { components: 0, tokens: 0 } })).not.toContain(SPACE);
  });

  it('names the component by its keys and the read tool, and inlines none of its data', async () => {
    const prompt = await build({});

    expect(prompt).toContain('"key":"Card"');
    expect(prompt).toContain('node /eds/read.mjs');
    expect(prompt).not.toContain('Raw component data');
    expect(prompt).not.toContain('Component source references');
    await expect(prompt).toMatchFileSnapshot('__snapshots__/generation-prompt.md');
  });
});
