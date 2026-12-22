import { describe, expect, it } from 'vitest';
import { buildPrompt } from '../../../src/agents/prompts/build-prompt.js';
import type { PromptOptions } from '../../../src/agents/types/prompts.js';

const HEADINGS = {
  'complex-types': '## Resolving complex types',
  'nested-objects': '## Nested object props',
  slots: '## Slots',
  tokens: '## Resolving `token_kind`',
  space: '## Existing entities in the target space',
};

const component = (props: object[], slots: object[] = []) =>
  JSON.stringify([{ name: 'Card', source: 'src/Card.tsx', props, slots }]);

const simple: Partial<PromptOptions> = {
  rawComponentsInline: component([
    { name: 'label', type: 'string', required: true },
    { name: 'tone', type: "'info' | 'warning' | undefined", required: false },
    { name: 'count', type: 'number', required: false },
  ]),
  componentSourceRefs: [{ component: 'Card', sourcePath: 'src/Card.tsx', content: 'export const Card = () => null;' }],
};

const build = (overrides: Partial<PromptOptions>) =>
  buildPrompt({ skill: 'components', mode: 'autonomous', outDir: '/tmp/out', ...simple, ...overrides });

describe('generation skill sections', () => {
  it('leaves out every conditional section a simple component does not need, and keeps the core rules', async () => {
    const prompt = await build({});

    for (const heading of Object.values(HEADINGS)) expect(prompt).not.toContain(heading);
    expect(prompt).toContain('## Decision tree');
    expect(prompt).toContain('## Before emitting, check');
    expect(prompt).not.toContain('<!--');
  });

  it('includes each section when its input is present', async () => {
    const triggers: Record<keyof typeof HEADINGS, Partial<PromptOptions>> = {
      'complex-types': { rawComponentsInline: component([{ name: 'onClick', type: '() => void' }]) },
      'nested-objects': { rawComponentsInline: component([{ name: 'item', type: '{ url?: string }' }]) },
      slots: { rawComponentsInline: component([], [{ name: 'children' }]) },
      tokens: {
        componentSourceRefs: [
          {
            component: 'Card',
            sourcePath: 'src/Card.tsx',
            content: 'const Card = ({ gap = tokens.spacingM }) => null',
          },
        ],
      },
      space: {
        spaceInventoryIndexInline: JSON.stringify({ tokens: { file: 't', count: 0 }, components: { count: 3 } }),
      },
    };

    for (const [section, overrides] of Object.entries(triggers)) {
      const prompt = await build(overrides);
      for (const [other, heading] of Object.entries(HEADINGS))
        expect(prompt.includes(heading), `${section} → ${other}`).toBe(
          other === section || (section === 'nested-objects' && other === 'complex-types'),
        );
    }
  });

  it('includes token resolution when the space or the run supplies tokens, even without token use in the source', async () => {
    const fromSpace = await build({
      spaceInventoryIndexInline: JSON.stringify({ tokens: { file: 't', count: 12 }, components: { count: 0 } }),
    });
    const fromRun = await build({ tokenMapInline: '{"--brand":"color.brand"}' });
    const fromProp = await build({
      rawComponentsInline: component([{ name: 'gap', type: 'string', tokenReference: '--gap' }]),
    });

    for (const prompt of [fromSpace, fromRun, fromProp]) expect(prompt).toContain(HEADINGS.tokens);
  });

  it('shows a stored omission proof and states the proof-only exclusion rule', async () => {
    const prompt = await build({
      rawComponentsInline: component([
        { name: 'label', type: 'string', required: true },
        { name: 'onClose', type: '() => void', required: false, omissionProof: { kind: 'runtime-callback' } },
      ]),
    });

    expect(prompt).toContain('"omissionProof":{"kind":"runtime-callback"}');
    await expect(prompt).toMatchFileSnapshot('__snapshots__/generation-prompt.md');
  });

  it('keeps every section when the component data cannot be read', async () => {
    const prompt = await build({ rawComponentsInline: 'not json' });

    for (const heading of Object.values(HEADINGS).filter((h) => h !== HEADINGS.space))
      expect(prompt).toContain(heading);
  });
});
