import { expect, it } from 'vitest';
import { Project } from 'ts-morph';
import {
  deriveEditableRepresentationPlans,
  LOCAL_NATIVE_PROPERTY_PROFILE,
  prepareAnalysisRepresentationCandidates,
  projectProperty,
  type JsonValue,
  type PropertyModel,
} from '@contentful/experience-design-system-types';
import { captureNativeSource } from '../../../../../src/steps/extraction/src/candidates/native-source.js';

const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { strict: true } });
let files = 0;

function model(typeText: string, defaultValue?: JsonValue): PropertyModel {
  const file = project.createSourceFile(`/value-${files++}.ts`, `type Value = ${typeText};`);
  const declaration = file.getTypeAliasOrThrow('Value');
  const { graph } = captureNativeSource(declaration.getType(), declaration, true, ['value']);
  return {
    identity: {
      componentId: 'c',
      propertyId: '["c","value"]',
      key: 'value',
      sourceRevision: 'r',
      nodeId: graph.rootId,
    },
    source: {
      typeText,
      graph: graph as PropertyModel['source']['graph'],
      shape: null,
      observations: [],
      ...(defaultValue === undefined
        ? {}
        : { default: { expression: JSON.stringify(defaultValue), state: 'value' as const, value: defaultValue } }),
    },
    category: 'content',
    defaultIntent: { action: 'absent' },
  } as PropertyModel;
}

const plans = (typeText: string, defaultValue?: JsonValue) =>
  deriveEditableRepresentationPlans(model(typeText, defaultValue));
const strategies = (typeText: string) => {
  const result = prepareAnalysisRepresentationCandidates(model(typeText)).candidates.map(
    (candidate) => candidate.strategy,
  );
  const kinds = plans(typeText).map((plan) => plan.kind);
  for (const strategy of result) expect(kinds).toContain(strategy);
  return result;
};
const nativePlan = (typeText: string, defaultValue?: JsonValue) => {
  const plan = plans(typeText, defaultValue).find((candidate) => candidate.kind === 'native');
  expect(plan).toBeDefined();
  return plan!;
};

it.each([
  'string | number',
  "'sm' | 'md' | number",
  "'auto' | 0",
  '`${number}px` | number',
  '`${number}px`',
  'string | number | null',
  "'sm' | 'md' | number | undefined",
])('holds %s natively as text', (typeText) => {
  expect(strategies(typeText)).toEqual(['native']);
  expect(nativePlan(typeText).nativeDefinition).toMatchObject({ $type: 'string' });
  expect(nativePlan(typeText).nativeDefinition).not.toHaveProperty('$values');
});

it.each([
  ['string | number', ['x']],
  ["'auto' | 0", ['auto']],
])('rejects a text field that narrows %s to fixed values', (typeText, values) => {
  const project = (representation: Record<string, unknown>) =>
    projectProperty(
      {
        ...model(typeText),
        representation: { $category: 'content', $required: true, ...representation },
      } as PropertyModel,
      LOCAL_NATIVE_PROPERTY_PROFILE,
      { capabilities: { ':mapper': 'enabled', ':default': 'enabled' } },
    ).outcome;
  expect(project({ $type: 'string' })).toBe('supported');
  expect(project({ $type: 'string', $values: values })).toBe('unsupported');
});

it.each(['string | boolean', 'number | boolean'])('does not widen %s to text', (typeText) => {
  expect(strategies(typeText)).not.toContain('native');
});

it.each(['{ label: string; width: string | number }', "{ label: string; width: 'auto' | 0 }"])(
  'holds a record with a number-or-text field natively: %s',
  (typeText) => {
    expect(strategies(typeText)).toEqual(['native']);
    expect(nativePlan(typeText).nativeDefinition).toMatchObject({ $fields: { width: { $type: 'string' } } });
  },
);

it('keeps the requiredness of a number-or-text field', () => {
  expect(nativePlan('{ label: string; width?: string | number }').nativeDefinition).toMatchObject({
    $fields: { width: { $type: 'string', $required: false } },
  });
  expect(nativePlan('{ label: string; width: string | number | null }').nativeDefinition).toMatchObject({
    $fields: { width: { $type: 'string', $required: false } },
  });
});

it('holds a union branch with a number-or-text field natively', () => {
  const typeText = "{ kind: 'a'; width: string | number } | { kind: 'b' }";
  expect(strategies(typeText)).toEqual(['native']);
  expect(nativePlan(typeText, { kind: 'a', width: 3 }).nativeDefinition?.$default).toEqual({ kind: 'a', width: '3' });
});

it('turns a numeric default into text', () => {
  expect(nativePlan('string | number', 12).nativeDefinition?.$default).toBe('12');
  expect(nativePlan("'auto' | 0", 0).nativeDefinition?.$default).toBe('0');
  expect(
    nativePlan('{ label: string; width: string | number }', { label: 'a', width: 12 }).nativeDefinition?.$default,
  ).toEqual({
    label: 'a',
    width: '12',
  });
});

it('models an open-key dictionary and keeps fixed keys with flat values native', () => {
  expect(strategies('Record<string, { label: string; count: number }>')).toEqual(['component-model']);
  expect(strategies('Record<string, string>')).toEqual(['component-model']);
  expect(strategies("Record<'sm' | 'md', string>")).toEqual(['native']);
  expect(strategies("Record<'sm' | 'md', { label: string }>")).toEqual(['component-model']);
  const plan = plans('Record<string, { label: string; count: number }>').find(
    (candidate) => candidate.kind === 'component-model',
  )!;
  expect(plan.models.map((generated) => Object.keys(generated.entry.$properties).sort())).toEqual(
    expect.arrayContaining([['key'], ['count', 'label']]),
  );
});

it.each(['Record<string, unknown>', '{ [key: string]: any }', 'Record<string, () => void>'])(
  'offers nothing for a dictionary of %s',
  (typeText) => {
    expect(strategies(typeText)).toEqual([]);
  },
);

it('models a tuple or dictionary value holding a record native cannot hold', () => {
  expect(strategies('[{ label: string; detail: { flag: boolean } }, string]')).toEqual(['component-model']);
  expect(strategies('[{ label: string }, string]')).toEqual([]);
});
