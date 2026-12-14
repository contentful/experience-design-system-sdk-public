import { describe, expect, it } from 'vitest';
import { generationLog } from '../../../src/tui/import/steps/08-generation/log.js';
import type { GenerationInput, GenerationResult } from '../../../src/tui/import/steps/08-generation/types.js';

const input: GenerationInput = {
  sessionId: 's1',
  decisions: { accepted: ['Card', 'Hero', 'Tile'], rejected: [] },
  cachedNames: Promise.resolve([]),
  tokensPath: '',
  tokenSessionId: null,
  existingEntitiesPath: null,
  agent: 'claude',
  promptOverrides: [],
  noCache: true,
  hasTokens: false,
};

const prompt = (largest: string, largestChars: number) => ({
  prompt_chars: 812_340,
  sections: { [largest]: largestChars, component: 4_000 },
  largest_section: largest,
  component: { props: 12, slots: 1, longest_prop_type: { name: 'sx', chars: 900 } },
  source: { main_chars: 8_000, sibling_files: 3, sibling_chars: 4_000, truncated_siblings: 0 },
  space: { components: 500, tokens: 5_000 },
});

describe('the Generation debug log', () => {
  it('says how big the prompt was, what made it that size, and how each call ended, when components fail in the agent', () => {
    const result: GenerationResult = {
      ok: false,
      step: 'generate components',
      message: 'agent exited with code 1 — Prompt is too long',
      failedComponents: 3,
      componentDiagnostics: [
        {
          component: 'Card',
          prompt: prompt('allowlist', 700_112),
          attempts: [
            { attempt: 1, exit_code: 1, timed_out: false, stdout_chars: 18, stderr_chars: 0 },
            { attempt: 2, exit_code: 1, timed_out: false, stdout_chars: 18, stderr_chars: 0 },
          ],
        },
      ],
    };

    const { summary, data } = generationLog({ input, result, rows: [] });

    const written = summary.join('\n');
    expect(written).toContain('Failed in the agent: 3 components');
    expect(written).toContain('Target space: 500 components, 5000 tokens');
    expect(written).toContain('- Card: 812,340 characters, largest input allowlist 700,112; 2 calls: exit 1, exit 1');
    expect(data).toMatchObject({ failed_components: 3, component_diagnostics: [{ component: 'Card' }] });
  });

  it('names the model the default resolves to, instead of only saying "default model"', () => {
    const { summary, data } = generationLog({
      input,
      result: { ok: false, step: 'generate components', message: 'boom' },
      rows: [],
    });

    expect(data.resolved_model).toEqual(expect.any(String));
    expect(data.resolved_model).not.toBe('');
    expect(summary.join('\n')).toContain(`default model: ${String(data.resolved_model)}`);
  });
});
