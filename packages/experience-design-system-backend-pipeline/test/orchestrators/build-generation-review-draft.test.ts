import { describe, expect, it } from 'vitest';
import { buildGenerationReviewDraft } from '../../src/orchestrators/run-generate-components-session/helpers/build-generation-review-draft.js';

const base = { $type: 'component' as const, $properties: {} };

describe('excluded properties in retained proposals', () => {
  it.each(['boolean', 'string', 'number'])('uses the extracted %s type after a prior classification', (type) => {
    const stdout = [
      { tool: 'classify_prop', prop: 'value', cdf_type: 'enum', cdf_category: 'design', values: ['a'] },
      { tool: 'exclude_prop', prop: 'value' },
    ]
      .map((call) => JSON.stringify(call))
      .join('\n');
    const draft = buildGenerationReviewDraft(stdout, base, [{ name: 'value', type, required: false }]);
    expect(draft.$properties.value).toEqual({
      $type: type === 'boolean' ? 'boolean' : 'string',
      $category: 'unattached',
    });
  });

  it('keeps the extracted description of an excluded prop', () => {
    const stdout = JSON.stringify({ tool: 'exclude_prop', prop: 'value' });
    const draft = buildGenerationReviewDraft(stdout, base, [
      { name: 'value', type: 'string', required: false, description: 'From the source.' },
    ]);
    expect(draft.$properties.value).toEqual({
      $type: 'string',
      $category: 'unattached',
      $description: 'From the source.',
    });
  });
});

describe('cleared values and defaults in retained proposals', () => {
  const tone = { name: 'tone', type: 'string', required: false, defaultValue: 'a' };
  const draftTone = (call: Record<string, unknown>) =>
    buildGenerationReviewDraft(
      JSON.stringify({ tool: 'classify_prop', prop: 'tone', cdf_type: 'string', cdf_category: 'design', ...call }),
      base,
      [tone],
    ).$properties.tone;

  it('leaves a cleared values list and default out of the draft', () => {
    expect(draftTone({ values: null, default_intent: { action: 'clear' } })).toEqual({
      $type: 'string',
      $category: 'design',
    });
  });

  it('follows the default intent', () => {
    expect(draftTone({ default_intent: { action: 'set', value: 'b' } })).toMatchObject({ $default: 'b' });
    expect(draftTone({ default: 'b' })).toMatchObject({ $default: 'b' });
    expect(draftTone({ default_intent: { action: 'absent' } })).toMatchObject({ $default: 'a' });
    expect(draftTone({})).toMatchObject({ $default: 'a' });
  });

  it('keeps the extracted values and default, not the base ones, when the call leaves them out', () => {
    const withTone = {
      ...base,
      $properties: {
        tone: { $type: 'string' as const, $category: 'design' as const, $values: ['guess'], $default: 'guess' },
      },
    };
    const stdout = JSON.stringify({ tool: 'classify_prop', prop: 'tone', cdf_type: 'string', cdf_category: 'design' });
    const draft = buildGenerationReviewDraft(stdout, withTone, [
      { name: 'tone', type: 'string', required: false, allowedValues: ['a', 'b'], defaultValue: 'a' },
    ]);
    expect(draft.$properties.tone).toEqual({
      $type: 'string',
      $category: 'design',
      $values: ['a', 'b'],
      $default: 'a',
    });
  });

  it('keeps no extracted values or default on a model selection', () => {
    const stdout = JSON.stringify({
      tool: 'classify_prop',
      prop: 'tone',
      representation_selection: { strategy: 'component-model', candidateId: 'c1' },
      reason: 'A model.',
    });
    const draft = buildGenerationReviewDraft(stdout, base, [
      { name: 'tone', type: 'string', required: false, allowedValues: ['a', 'b'], defaultValue: 'a' },
    ]);
    expect(draft.$properties.tone).toEqual({});
  });

  it('takes a token default from the resolved base, with no values', () => {
    const withGap = {
      ...base,
      $properties: { gap: { $type: 'token' as const, $category: 'design' as const, $default: 'spacing.small' } },
    };
    const stdout = JSON.stringify({ tool: 'classify_prop', prop: 'gap', cdf_type: 'token', cdf_category: 'design' });
    const draft = buildGenerationReviewDraft(stdout, withGap, [
      { name: 'gap', type: 'string', required: false, allowedValues: ['sm'], defaultValue: 'sm' },
    ]);
    expect(draft.$properties.gap).toEqual({ $type: 'token', $category: 'design', $default: 'spacing.small' });
  });
});
