import { describe, expect, it } from 'vitest';
import { buildPrompt } from '../../../src/agents/prompts/build-prompt.js';
import { buildComponentsPreamble } from '../../../src/agents/prompts/preambles/build-components-preamble.js';
import { parseToolCalls } from '../../../src/agents/parsers/parse-tool-calls.js';

const nestedComponent = JSON.stringify([
  {
    name: 'PromoCard',
    source: 'src/PromoCard.tsx',
    props: [
      { name: 'image', type: '{ url: string; alt: string; }', required: false },
      { name: 'links', type: '{ label: string; href: string; }[]', required: false },
    ],
    slots: [],
  },
]);

describe('generation type guidance', () => {
  it('offers only types the target platform has, plus Record and Array', () => {
    const line = buildComponentsPreamble()
      .split('\n')
      .find((text) => text.startsWith('- Valid cdf_type values:'));
    expect(line).toBe('- Valid cdf_type values: string, richtext, token, boolean, record, array');
  });

  it('describes scalar-only object props as Record and Array<Record> instead of flattening them', async () => {
    const prompt = await buildPrompt({
      skill: 'components',
      mode: 'autonomous',
      rawComponentsInline: nestedComponent,
      outDir: '',
      componentName: 'PromoCard',
    });

    expect(prompt).toContain('"prop":"image","cdf_type":"record"');
    expect(prompt).toContain('"prop":"links","cdf_type":"array"');
    expect(prompt).not.toMatch(/`media`|`link` type|parent_field/);

    const examples = prompt
      .split('\n')
      .filter(
        (line) =>
          line.startsWith('{"tool":"classify_prop","prop":"image"') ||
          line.startsWith('{"tool":"classify_prop","prop":"links"'),
      );
    const parsed = parseToolCalls(examples.join('\n'));
    expect(parsed.warnings).toEqual([]);
    expect(parsed.calls).toHaveLength(2);
  });
});
