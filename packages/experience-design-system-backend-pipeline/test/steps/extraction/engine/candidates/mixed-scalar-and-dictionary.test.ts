import { expect, it } from 'vitest';
import { Project } from 'ts-morph';
import {
  deriveEditableRepresentationPlans,
  prepareAnalysisRepresentationCandidates,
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

const strategies = (typeText: string) =>
  prepareAnalysisRepresentationCandidates(model(typeText)).candidates.map((candidate) => candidate.strategy);
const nativePlan = (typeText: string, defaultValue?: JsonValue) =>
  deriveEditableRepresentationPlans(model(typeText, defaultValue)).find((plan) => plan.kind === 'native');

it.each([
  'string | number',
  "'sm' | 'md' | number",
  '`${number}px` | number',
  'string | number | null',
  "'sm' | 'md' | number | undefined",
])('holds %s natively as text', (typeText) => {
  expect(strategies(typeText)).toEqual(['native']);
  expect(nativePlan(typeText)?.nativeDefinition).toMatchObject({ $type: 'string' });
  expect(nativePlan(typeText)?.nativeDefinition).not.toHaveProperty('$values');
});

it.each(['string | boolean', 'number | boolean'])('does not widen %s to text', (typeText) => {
  expect(strategies(typeText)).not.toContain('native');
});

it('holds a record with a number-or-text field natively', () => {
  expect(strategies('{ label: string; width: string | number }')).toEqual(['native']);
});

it('turns a numeric default into text', () => {
  expect(nativePlan('string | number', 12)?.nativeDefinition?.$default).toBe('12');
  expect(
    nativePlan('{ label: string; width: string | number }', { label: 'a', width: 12 })?.nativeDefinition?.$default,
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
  const plan = deriveEditableRepresentationPlans(model('Record<string, { label: string; count: number }>')).find(
    (candidate) => candidate.kind === 'component-model',
  )!;
  expect(plan.models.map((generated) => Object.keys(generated.entry.$properties).sort())).toEqual(
    expect.arrayContaining([['key'], ['count', 'label']]),
  );
});

it('models a tuple or dictionary value holding a record native cannot hold', () => {
  expect(strategies('[{ label: string; detail: { flag: boolean } }, string]')).toEqual(['component-model']);
  expect(strategies('[{ label: string }, string]')).toEqual([]);
});
