import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildArgs } from '../helpers/build-agent-args.js';
import { resolveAgent } from '../helpers/resolution/resolve-agent.js';
import { resolveAgentModel } from '../helpers/resolution/resolve-agent-model.js';
import { resolveModel } from '../helpers/resolution/resolve-model.js';

describe('Claude model selection', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('uses Sonnet when no model is configured', () => {
    vi.stubEnv('EDS_AGENT_MODEL_CLAUDE', '');
    expect(buildArgs('claude', 'Select components')).toEqual(['--print', '--model', 'sonnet', 'Select components']);
  });

  it('preserves explicitly configured models', () => {
    vi.stubEnv('EDS_AGENT_MODEL_CLAUDE', 'opus');
    expect(resolveAgentModel('claude', 'custom-model')).toBe('custom-model');
  });

  it('preserves the environment override', () => {
    vi.stubEnv('EDS_AGENT_MODEL_CLAUDE', 'opus');
    expect(resolveAgentModel('claude')).toBe('opus');
  });
});

describe('resolveAgent', () => {
  it('prefers the flag value when provided', () => {
    expect(resolveAgent('codex', 'claude')).toBe('codex');
  });
  it('falls back to the stored value when no flag', () => {
    expect(resolveAgent(undefined, 'claude')).toBe('claude');
  });
  it('falls back to the built-in default when neither is provided', () => {
    expect(resolveAgent(undefined, undefined)).toBe('claude');
  });
});

describe('resolveModel', () => {
  it('prefers the flag value', () => {
    expect(resolveModel('haiku', 'opus')).toBe('haiku');
  });
  it('returns undefined when neither is provided', () => {
    expect(resolveModel(undefined, undefined)).toBeUndefined();
  });
});
