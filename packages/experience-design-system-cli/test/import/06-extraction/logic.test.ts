import { describe, expect, it } from 'vitest';
import { isFullCacheHit, resolveAgentChoice } from '../../../src/tui/import/steps/06-extraction/logic.js';
import type { ExtractionProgress } from '../../../src/tui/import/steps/06-extraction/types.js';

const base = (overrides: Partial<ExtractionProgress> = {}): ExtractionProgress => ({
  scan: null,
  composition: 'resolving',
  selection: 'running',
  existingEntities: 'idle',
  tokens: 'idle',
  ...overrides,
});

describe('isFullCacheHit', () => {
  // A false positive skips the progress screen while a job is still running.
  it('is false while selection is still running', () => {
    expect(
      isFullCacheHit(
        base({
          scan: { scanned: 40, total: 40 },
          composition: 'cache-hit',
          selection: 'running',
          existingEntities: 'complete',
          tokens: 'complete',
        }),
      ),
    ).toBe(false);
  });
});

describe('resolveAgentChoice', () => {
  it('lets --agent win over the saved agent', () => {
    expect(resolveAgentChoice('cursor', { agent: 'codex' })).toEqual({ agent: 'cursor' });
  });

  it('reads agent:model and agent model from the flag', () => {
    expect(resolveAgentChoice('codex:gpt-5', {})).toEqual({ agent: 'codex', agentModel: 'gpt-5' });
    expect(resolveAgentChoice('codex gpt-5', {})).toEqual({ agent: 'codex', agentModel: 'gpt-5' });
  });

  it('ignores saved values that are not strings', () => {
    expect(resolveAgentChoice(undefined, { agent: 7, agentModel: null })).toEqual({ agent: 'claude' });
  });
});
