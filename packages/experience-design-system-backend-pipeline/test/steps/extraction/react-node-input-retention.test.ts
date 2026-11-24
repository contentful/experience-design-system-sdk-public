import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { extractReactComponents as adapterReact } from '../../../src/steps/extraction/src/framework-adapters/react/extract-react-components.js';
import { extractReactComponents } from '../../../src/steps/extraction/src/framework-adapters/react/extractor.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function fixture(source: string) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'node-input-retention-')));
  roots.push(root);
  const path = join(root, 'Example.tsx');
  writeFileSync(path, source);
  return { root, path };
}

it.each([
  'ReactNode',
  'ReactNode[]',
  'Array<ReactNode>',
  'ReactElement<string>',
  '{ value: ReactElement<string> }',
  '{ value: ReactElement<string> }[]',
])('retains equivalent renamed source inputs without converting type spelling to slots: %s', async (type) => {
  const { path } = fixture(`
      export function Example(props: { title: ${type}; unusual: ${type}; count: number }) {
        return <div>{props.title}{props.unusual}{props.count}</div>;
      }
    `);
  for (const extract of [extractReactComponents, adapterReact]) {
    const component = (await extract([path])).components[0]!;
    expect(component.props.map((prop) => prop.name)).toEqual(['count', 'title', 'unusual']);
    expect(component.slots).toEqual([]);
    expect(component.props.find((prop) => prop.name === 'title')?.type).toBe(
      component.props.find((prop) => prop.name === 'unusual')?.type,
    );
    for (const name of ['title', 'unusual']) {
      expect(component.sourceCandidates?.find((candidate) => candidate.name === name)).toMatchObject({
        declaredRequired: true,
        projection: { kind: 'prop' },
      });
      expect(
        component.componentFacts?.sourceObservations?.inputOutput?.witnesses.some(
          (witness) => witness.inputName === name,
        ),
      ).toBe(true);
    }
  }
});

it('preserves resolved nested fields and defaults when their type contains a renderable spelling', async () => {
  const { path } = fixture(`
    type ReactElement<T> = { value: T };
    export function Example({ payload = { label: 'initial', view: { value: 'fixed' } } }: {
      payload?: { label: string; view: ReactElement<string> }
    }) { return <div>{payload.label}</div>; }
  `);
  const component = (await extractReactComponents([path])).components[0]!;
  expect(component.props.map((prop) => prop.name)).toEqual(['payload']);
  expect(component.props[0]).toMatchObject({
    required: false,
    defaultValue: "{ label: 'initial', view: { value: 'fixed' } }",
  });
  expect(component.slots).toEqual([]);
  const candidate = component.sourceCandidates!.find((item) => item.name === 'payload')!;
  expect(candidate.facts?.sourceDefault?.expression).toBe("{ label: 'initial', view: { value: 'fixed' } }");
  expect(candidate.facts?.sourceGraph?.nodes.flatMap((node) => node.fields ?? [])).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ key: 'label' }),
      expect.objectContaining({ key: 'view' }),
      expect.objectContaining({ key: 'value' }),
    ]),
  );
});
