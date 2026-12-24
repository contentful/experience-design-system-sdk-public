import { describe, expect, it } from 'vitest';
import { buildPrompt } from '../../../src/agents/prompts/build-prompt.js';
import { buildComponentsPreamble } from '../../../src/agents/prompts/preambles/build-components-preamble.js';
import { parseToolCalls } from '../../../src/agents/parsers/parse-tool-calls.js';
import { toPromptComponent } from '../../../src/agents/prompts/helpers/to-prompt-component.js';
import type { RawComponentDefinition } from '../../../src/steps/extraction/src/types/component.js';
import { withSourceShapes } from '../../../src/orchestrators/run-extract-and-compose-session/helpers/with-source-shapes.js';
import {
  getOrCreateSession,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../../src/persistence/src/session/repositories/db.js';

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

describe('model guidance in the generation prompt', () => {
  it('tells the agent to read the model and select it, with an example the parser accepts', async () => {
    const prompt = await buildPrompt({ skill: 'components', mode: 'autonomous', outDir: '', componentName: 'Hero' });

    expect(prompt).toContain('## Model props');
    expect(prompt).toContain('Read `model COMPONENT_ID PROP`');
    expect(prompt).toContain('carries `"representation_selection"');
    const example = prompt
      .split('\n')
      .find((line) => line.includes('"representation_selection"') && line.startsWith('{'));
    const parsed = parseToolCalls(example!);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.calls).toEqual([
      expect.objectContaining({
        prop: 'cta',
        representation_selection: { strategy: 'component-model', candidateId: '<candidateId from model>' },
      }),
    ]);
  });
});

describe('source shapes in the generation prompt', () => {
  it('saves the resolved shape of a named type with its prop and hands it to generation', () => {
    const shape = { $type: 'record', $required: false, $fields: { url: { $type: 'string', $required: true } } };
    const [component] = withSourceShapes([
      {
        name: 'PromoCard',
        source: 'src/PromoCard.tsx',
        framework: 'react',
        props: [
          { name: 'link', type: 'LabeledLink', required: false },
          { name: 'title', type: 'string', required: true },
        ],
        slots: [],
        sourceCandidates: [
          { name: 'link', facts: { advisoryShape: shape } },
          { name: 'title', facts: { advisoryShape: { $type: 'string', $required: true } } },
        ],
      } as unknown as RawComponentDefinition,
    ]);
    const db = openPipelineDb(':memory:');
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      const { sourceCandidates: _candidates, ...withoutCandidates } = component!;
      storeRawComponents(db, sessionId, [withoutCandidates]);
      const proven = {
        name: 'onClose',
        type: '() => void',
        required: false,
        omissionProof: { kind: 'runtime-callback' as const, calls: [] },
      };
      expect(toPromptComponent({ ...component!, props: [proven] }).props).toEqual([
        { name: 'onClose', type: '() => void', required: false, omissionProof: { kind: 'runtime-callback' } },
      ]);
      expect(toPromptComponent(loadRawComponents(db, sessionId)[0]!).props).toEqual([
        { name: 'link', type: 'LabeledLink', required: false, sourceShape: shape },
        { name: 'title', type: 'string', required: true },
      ]);
    } finally {
      db.close();
    }
  });
});
