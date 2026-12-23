import { describe, expect, it } from 'vitest';
import { generationLog } from '../../../src/tui/import/steps/08-generation/log.js';
import type { GenerationInput, GenerationResult } from '../../../src/tui/import/steps/08-generation/types.js';

const input: GenerationInput = {
  sessionId: 's1',
  decisions: { accepted: ['Card', 'Hero', 'Tile'], rejected: [] },
  tokensPath: '',
  tokenSessionId: null,
  agent: 'claude',
  promptOverrides: [],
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

  it('says what the agent CLI ran with, how far each call got, and how much context was free', () => {
    const trace = {
      cli_version: '1.2.3',
      model: 'claude-sonnet-5-5',
      tools: 40,
      mcp_tools: 30,
      mcp_servers: [
        { name: 'docs', status: 'connected' },
        { name: 'tickets', status: 'needs-auth' },
      ],
      requests: [
        { input_tokens: 35_010, output_tokens: 40 },
        { input_tokens: 210_002, output_tokens: 0 },
      ],
      peak_input_tokens: 210_002,
      tool_calls: [{ name: 'Read', input_chars: 39, result_chars: 120_000 }],
      context_window: 200_000,
      result: { subtype: 'success', is_error: true, message: 'Prompt is too long' },
    };
    const result: GenerationResult = {
      ok: false,
      step: 'generate components',
      message: 'agent exited with code 1 — Prompt is too long',
      failedComponents: 1,
      componentDiagnostics: [
        {
          component: 'Card',
          prompt: prompt('instructions_and_framing', 65_000),
          attempts: [{ attempt: 1, exit_code: 1, timed_out: false, stdout_chars: 0, stderr_chars: 18, trace }],
          context_probe: {
            total: 200_000,
            occupied: 41_000,
            reserved: 33_000,
            free: 126_000,
          },
        },
      ],
    };

    const written = generationLog({ input, result, rows: [] }).summary.join('\n');

    expect(written).toContain(
      '  - call 1: Claude Code 1.2.3, claude-sonnet-5-5, context window 200,000; 2 requests, peak input 210,002 tokens; tools: Read (39 in, 120,000 back); MCP: docs (connected), tickets (needs-auth), 30 tools; ended: Prompt is too long',
    );
    expect(written).toContain('  - context: 200,000 total, 41,000 used, 33,000 reserved, 126,000 free');
  });

  it('says when the context could not be read, and leaves call lines out when the agent gave no trace', () => {
    const result: GenerationResult = {
      ok: false,
      step: 'generate components',
      message: 'agent exited with code 1',
      failedComponents: 1,
      componentDiagnostics: [
        {
          component: 'Card',
          prompt: prompt('component', 5_000),
          attempts: [{ attempt: 1, exit_code: 1, timed_out: false, stdout_chars: 0, stderr_chars: 0 }],
          context_probe: { error: 'spawn claude ENOENT' },
        },
      ],
    };

    const written = generationLog({ input, result, rows: [] }).summary.join('\n');

    expect(written).toContain('  - context: not available (spawn claude ENOENT)');
    expect(written).not.toContain('  - call 1');
  });

  it('writes every model naming warning', () => {
    const { summary, data } = generationLog({
      input,
      result: { ok: false, step: 'generate components', message: 'boom' },
      rows: [],
      modelWarnings: ['Card: models held without names: timed-out', 'Hero.cta: model skipped: stale'],
    });

    expect(summary).toEqual(
      expect.arrayContaining([
        'Model naming warnings:',
        '- Card: models held without names: timed-out',
        '- Hero.cta: model skipped: stale',
      ]),
    );
    expect(data).toMatchObject({
      model_warnings: ['Card: models held without names: timed-out', 'Hero.cta: model skipped: stale'],
    });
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
