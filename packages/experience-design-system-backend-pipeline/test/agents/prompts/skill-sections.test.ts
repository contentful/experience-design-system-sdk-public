import { describe, expect, it } from 'vitest';
import { buildPrompt } from '../../../src/agents/prompts/build-prompt.js';
import type { PromptOptions } from '../../../src/agents/types/prompts.js';

const CORE = ['## Resolving complex types', '## Nested object props', '## Slots', '## Finding evidence'];
const HEADINGS = {
  tokens: '## Resolving `token_kind`',
  space: '## Existing entities in the target space',
};

const keyed: Partial<PromptOptions> = {
  componentKeysInline: JSON.stringify([{ id: 'c1', key: 'Card', file: 'src/Card.tsx' }]),
  componentName: 'Card',
  readToolCommand: 'node /eds/read.mjs',
  readToolUsageInline: 'READ component COMPONENT_ID: read one component by id.',
};

const build = (overrides: Partial<PromptOptions>) =>
  buildPrompt({ skill: 'components', mode: 'autonomous', outDir: '/tmp/out', ...keyed, ...overrides });

describe('generation skill sections', () => {
  it('keeps the core rules and leaves out the conditional sections a run without tokens or space does not need', async () => {
    const prompt = await build({});

    for (const heading of CORE) expect(prompt).toContain(heading);
    for (const heading of Object.values(HEADINGS)) expect(prompt).not.toContain(heading);
    expect(prompt).toContain('## Decision tree');
    expect(prompt).not.toContain('<!--');
  });

  it('includes token resolution when the run or the space supplies tokens', async () => {
    const prompts = await Promise.all([
      build({ tokensInline: '[{"name":"color.brand"}]' }),
      build({ tokenMapInline: '{"--brand":"color.brand"}' }),
      build({ space: { components: 0, tokens: 12 } }),
    ]);

    for (const prompt of prompts) expect(prompt).toContain(HEADINGS.tokens);
  });

  it('includes the space section only when the space has entities', async () => {
    expect(await build({ space: { components: 3, tokens: 0 } })).toContain(HEADINGS.space);
    expect(await build({ space: { components: 0, tokens: 0 } })).not.toContain(HEADINGS.space);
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
