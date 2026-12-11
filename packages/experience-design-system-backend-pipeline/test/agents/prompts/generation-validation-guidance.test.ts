import { describe, expect, it } from 'vitest';
import { buildPrompt } from '../../../src/agents/prompts/build-prompt.js';

describe('generation validation guidance', () => {
  it.each(['explore-components', 'explore-inventory'] as const)(
    'supplies authorability and scalar-equivalence guidance during %s',
    async (skill) => {
      const prompt = await buildPrompt({ skill, mode: 'autonomous', outDir: '/tmp/out' });
      expect(prompt).toContain('equivalentAlternatives');
      expect(prompt).toContain('Check defaults, comparisons, transformations and every delegated path');
      expect(prompt).toContain(
        'Accessibility notification and lifecycle behavior is ordinarily application configuration',
      );
      expect(prompt).not.toContain('You own a passing handoff for the current assignment');
    },
  );
  it.each(['explore-components', 'explore-inventory', 'judge', 'verify'] as const)(
    'applies nullable authoring consistently throughout the %s prompt',
    async (skill) => {
      const prompt = await buildPrompt({ skill, mode: 'autonomous', outDir: '/tmp/out' });
      expect(prompt).toContain('editor required = source key required AND NOT positively nullable');
      expect(prompt).not.toContain('Do not make a required nullable input optional');
      expect(prompt).not.toContain('For established omission equivalence');
      expect(prompt).not.toContain('Supply an explicit source-bound null_handling judgment rather than');
    },
  );
});
