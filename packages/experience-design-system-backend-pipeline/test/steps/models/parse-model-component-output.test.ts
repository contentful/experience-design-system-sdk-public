import { describe, expect, it } from 'vitest';
import type { CDFComponentEntry } from '@contentful/experience-design-system-types';
import {
  parseModelComponentOutput,
  validateModelComponentOutput,
  type ExpectedModelInput,
} from '../../../src/steps/models/src/parsers/parse-model-component-output.js';

const OUTER = 'Model_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const INNER = 'Model_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const entry = (properties: string[], slots: string[] = []): CDFComponentEntry =>
  ({
    $type: 'component',
    $properties: Object.fromEntries(properties.map((name) => [name, { $type: 'string', $category: 'content' }])),
    ...(slots.length ? { $slots: Object.fromEntries(slots.map((name) => [name, {}])) } : {}),
  }) as CDFComponentEntry;

const expected: ExpectedModelInput[] = [
  {
    name: 'cta',
    plan: {
      models: [
        { key: OUTER, originalKey: OUTER, nodeId: 'n1', entry: entry(['label'], ['link']) },
        { key: INNER, originalKey: INNER, nodeId: 'n2', entry: entry(['href']) },
      ] as ExpectedModelInput['plan']['models'],
    },
  },
];

const call = (modelKey: string, name: string, fields: Record<string, unknown>, slots: Record<string, string> = {}) =>
  JSON.stringify({ tool: 'name_model', input: 'cta', modelKey, name, description: 'Holds data.', fields, slots });

const field = (category = 'content') => ({ category, description: 'Shown text.' });

const check = (stdout: string, taken: string[] = []) =>
  validateModelComponentOutput(parseModelComponentOutput(stdout), expected, new Set(taken));

describe('model component output', () => {
  it('accepts one call per model covering every field and slot', () => {
    const stdout = [
      'Reading the model first.',
      call(OUTER, 'HeroCta', { label: field() }, { link: 'The link.' }),
      call(INNER, 'HeroCtaLink', { href: field('design') }),
    ].join('\n');
    const result = check(stdout);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value[0]!.calls.map((item) => item.name)).toEqual(['HeroCta', 'HeroCtaLink']);
  });

  it('rejects unreadable, generated or taken names', () => {
    const inner = call(INNER, 'HeroCtaLink', { href: field() });
    expect(check([call(OUTER, '1Cta', { label: field() }, { link: 'x' }), inner].join('\n'))).toMatchObject({
      ok: false,
      feedback: expect.stringContaining('"1Cta" is not a readable component name'),
    });
    expect(check([call(OUTER, OUTER, { label: field() }, { link: 'x' }), inner].join('\n')).ok).toBe(false);
    expect(check([call(OUTER, 'Hero', { label: field() }, { link: 'x' }), inner].join('\n'), ['Hero'])).toMatchObject({
      ok: false,
      feedback: expect.stringContaining('"Hero" is already a component name'),
    });
  });

  it('rejects unknown, missing or recategorised fields and unknown models', () => {
    const inner = call(INNER, 'HeroCtaLink', { href: field() });
    expect(
      check([call(OUTER, 'HeroCta', { label: field(), extra: field() }, { link: 'x' }), inner].join('\n')),
    ).toMatchObject({ ok: false, feedback: expect.stringContaining('"fields" must cover exactly ["label"]') });
    expect(check([call(OUTER, 'HeroCta', { label: field('state') }, { link: 'x' }), inner].join('\n')).ok).toBe(false);
    expect(check(call(OUTER, 'HeroCta', { label: field() }, { link: 'x' }))).toMatchObject({
      ok: false,
      feedback: expect.stringContaining(`cta model ${INNER}: missing name_model call`),
    });
    expect(
      check(
        [call(OUTER, 'HeroCta', { label: field() }, { link: 'x' }), inner, call('Model_cccc', 'Other', {})].join('\n'),
      ).ok,
    ).toBe(false);
  });

  it('rejects a category the field type does not allow', () => {
    const literal: ExpectedModelInput[] = [
      {
        name: 'cta',
        plan: {
          models: [
            {
              key: OUTER,
              originalKey: OUTER,
              nodeId: 'n1',
              entry: {
                $type: 'component',
                $properties: {
                  kind: { $type: 'Literal', value: 'video', valueType: { $type: 'string' }, $category: 'content' },
                },
              } as CDFComponentEntry,
            },
          ] as ExpectedModelInput['plan']['models'],
        },
      },
    ];
    const result = validateModelComponentOutput(
      parseModelComponentOutput(call(OUTER, 'MediaVideo', { kind: field('design') })),
      literal,
      new Set(),
    );
    expect(result).toMatchObject({
      ok: false,
      feedback: expect.stringContaining('field "kind" (Literal) can\'t be design'),
    });
  });

  it('rejects two models of one plan with the same name', () => {
    const stdout = [
      call(OUTER, 'HeroCta', { label: field() }, { link: 'x' }),
      call(INNER, 'HeroCta', { href: field() }),
    ].join('\n');
    expect(check(stdout)).toMatchObject({
      ok: false,
      feedback: expect.stringContaining('"HeroCta" is used for more than one model'),
    });
  });
});
