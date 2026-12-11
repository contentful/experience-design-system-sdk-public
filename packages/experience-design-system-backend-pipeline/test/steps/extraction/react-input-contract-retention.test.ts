import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { extractReactComponents as adapterReact } from '../../../src/steps/extraction/src/framework-adapters/react/extract-react-components.js';
import { Project, SyntaxKind } from 'ts-morph';
import {
  applyReactStructuralSlotEvidence,
  synthesizeReactStructuralSlots,
} from '../../../src/steps/extraction/src/framework-adapters/react/helpers/synthesize-react-structural-slots.js';
import { resolvePropsType } from '../../../src/steps/extraction/src/framework-adapters/react/helpers/resolve-react-props-type.js';
import { extractReactComponents } from '../../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { buildComponentLookupMaps } from '../../../src/steps/extraction/src/framework-adapters/shared/helpers/build-component-lookup-maps.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function fixture(source: string) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'react-input-contract-')));
  roots.push(root);
  const path = join(root, 'Example.tsx');
  writeFileSync(path, source);
  return { root, path };
}

it.each(['string', 'boolean', '() => string', '{ value: string }'])(
  'turns a declared children input of any domain into the default slot: %s',
  async (domain) => {
    const { path } = fixture(`
      export function Example(props: { children: ${domain}; unusual: ${domain} }) {
        return <div />;
      }
    `);
    for (const extract of [extractReactComponents, adapterReact]) {
      const component = (await extract([path])).components[0]!;
      expect(component.props.map((prop) => prop.name)).toEqual(['unusual']);
      expect(component.slots).toEqual([{ name: 'children', isDefault: true }]);
      for (const [name, kind] of [
        ['children', 'slot'],
        ['unusual', 'prop'],
      ]) {
        expect(component.sourceCandidates?.find((candidate) => candidate.name === name)).toMatchObject({
          declaredRequired: true,
          projection: { kind },
        });
      }
    }
  },
);

it('drops a never-typed children input without guessing a slot', async () => {
  const { path } = fixture(`
    export function Example(props: { children: never; unusual: never }) {
      return <div />;
    }
  `);
  for (const extract of [extractReactComponents, adapterReact]) {
    const component = (await extract([path])).components[0]!;
    expect(component.props.map((prop) => prop.name)).toEqual(['unusual']);
    expect(component.slots).toEqual([]);
  }
});

it.each([
  'const { children } = props; return <div />;',
  'const unused = props.children; return <div />;',
  'const unused = <div>{props.children}</div>; return <div />;',
  'return <div title={props.children} />;',
  'return <div>{props.children}</div>;',
])('keeps a declared children input as the default slot whatever the body reads: %s', async (body) => {
  const { path } = fixture(`export function Example(props: { children: string }) { ${body} }`);
  const component = (await extractReactComponents([path])).components[0]!;
  expect(component.props).toEqual([]);
  expect(component.slots).toEqual([{ name: 'children', isDefault: true }]);
});

it.each([
  ['FC', [{ name: 'children', isDefault: true }]],
  ['FunctionComponent', [{ name: 'children', isDefault: true }]],
  ['UnfamiliarCallable', []],
])(
  'uses the resolved callable parameter and guesses children only from %s function component typing',
  async (typeName, slots) => {
    const { path } = fixture(`
      type ${typeName}<Ignored, Actual> = (props: Actual) => unknown;
      export const Example: ${typeName}<{ fabricated: number }, { label: string }> =
        (props) => <div>{props.label}</div>;
    `);
    const component = (await extractReactComponents([path])).components[0]!;
    expect(component.props.map((prop) => prop.name)).toEqual(['label']);
    expect(component.slots).toEqual(slots);
    expect(component.sourceCandidates?.map((candidate) => candidate.name)).toEqual(['label']);
  },
);

it.each(['ExpandProps', 'PropsWithChildren', 'UnfamiliarWrapper'])(
  'preserves instantiated compiler declarations instead of substituting the argument to %s',
  async (wrapper) => {
    const { path } = fixture(`
      type ${wrapper}<Ignored> = { count: number; children?: boolean };
      export function Example(props: ${wrapper}<{ fabricated: string }>) { return <div>{props.count}</div>; }
    `);
    const component = (await extractReactComponents([path])).components[0]!;
    expect(component.props).toEqual([expect.objectContaining({ name: 'count', type: 'number', required: true })]);
    expect(component.slots).toEqual([{ name: 'children', isDefault: true }]);
    expect(component.sourceCandidates?.map((candidate) => candidate.name)).toEqual(['children', 'count']);
  },
);

it('adds structural references only to slots without declared allowed components', () => {
  const project = new Project({ useInMemoryFileSystem: true });
  const file = project.createSourceFile(
    'Example.tsx',
    `
    interface ItemProps { value: string }
    export function Item() { return <span />; }
    export function Sibling() { return <aside />; }
    function unrelated(child: any): child is { props: ItemProps } { return child.type === Sibling; }
    export function Example() { return <div><Item /></div>; }
  `,
  );
  const source = file.getFilePath();
  const item = { name: 'Item', source, framework: 'react' as const, props: [], slots: [], _propsTypeName: 'ItemProps' };
  const sibling = { name: 'Sibling', source, framework: 'react' as const, props: [], slots: [] };
  const owner = {
    name: 'Example',
    source,
    framework: 'react' as const,
    props: [],
    slots: [
      { name: 'children', isDefault: true },
      { name: 'aside', isDefault: false, allowedComponents: ['Sibling'] },
    ],
    _funcNode: file.getFunctionOrThrow('Example'),
  };
  synthesizeReactStructuralSlots([item, sibling, owner], project);
  applyReactStructuralSlotEvidence([item, sibling, owner], buildComponentLookupMaps([item, sibling, owner]));
  expect(owner.slots).toEqual([
    { name: 'children', isDefault: true, structuralAllowedComponents: ['Item', 'Sibling'] },
    { name: 'aside', isDefault: false, allowedComponents: ['Sibling'] },
  ]);
});

it('adds a default children slot for a component that maps a prop to another component', () => {
  const project = new Project({ useInMemoryFileSystem: true });
  const file = project.createSourceFile(
    'List.tsx',
    `
    export function Item(props: { label: string }) { return <li />; }
    export function List({ items }: { items: string[] }) { return <ul>{items.map((i) => <Item label={i} />)}</ul>; }
  `,
  );
  const source = file.getFilePath();
  const item = { name: 'Item', source, framework: 'react' as const, props: [], slots: [] };
  const list = {
    name: 'List',
    source,
    framework: 'react' as const,
    props: [{ name: 'items', type: 'string[]', required: true }],
    slots: [],
    _funcNode: file.getFunctionOrThrow('List'),
  };
  synthesizeReactStructuralSlots([item, list], project);
  applyReactStructuralSlotEvidence([item, list], buildComponentLookupMaps([item, list]));
  expect(list.slots).toEqual([{ name: 'children', isDefault: true, structuralAllowedComponents: ['Item'] }]);
});

it('keeps structural references to components that live under another tsconfig', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'react-structural-contexts-')));
  roots.push(root);
  const tsconfig = JSON.stringify({ compilerOptions: { jsx: 'react-jsx', strict: true }, include: ['*.tsx'] });
  for (const dir of ['a', 'b']) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, 'tsconfig.json'), tsconfig);
  }
  writeFileSync(
    join(root, 'a', 'List.tsx'),
    `
    import type { ReactNode } from 'react';
    import { Item } from '../b/Item';
    export function List({ items }: { items: string[] }) { return <ul>{items.map((i) => <Item key={i} label={i} />)}</ul>; }
    export function Card({ children }: { children?: ReactNode }) { return <div><Item label="x" />{children}</div>; }
  `,
  );
  writeFileSync(
    join(root, 'b', 'Item.tsx'),
    `export function Item({ label }: { label: string }) { return <li>{label}</li>; }`,
  );
  const { components } = await extractReactComponents([join(root, 'a', 'List.tsx'), join(root, 'b', 'Item.tsx')]);
  const slotsOf = (name: string) => components.find((component) => component.name === name)?.slots;
  expect(slotsOf('List')).toEqual([{ name: 'children', isDefault: true, structuralAllowedComponents: ['Item'] }]);
  expect(slotsOf('Card')).toEqual([{ name: 'children', isDefault: true, structuralAllowedComponents: ['Item'] }]);
});

it.each(['PropsWithChildren', 'ArbitraryWrapper'])(
  'retains all compiler-instantiated members of a genuine generic child contract: %s',
  async (wrapper) => {
    const { path } = fixture(`
      type ${wrapper}<P> = P & { children?: string };
      export function Example(props: ${wrapper}<{ label: string }>) { return <div>{props.label}{props.children}</div>; }
    `);
    const component = (await extractReactComponents([path])).components[0]!;
    expect(component.props.map((prop) => prop.name)).toEqual(['label']);
    expect(component.props[0]).toMatchObject({ type: 'string', required: true });
    expect(component.slots).toEqual([{ name: 'children', isDefault: true }]);
    expect(component.sourceCandidates?.map((candidate) => candidate.name)).toEqual(['children', 'label']);
  },
);

it.each(['any', 'unknown'])('preserves an unresolved callback domain regardless of helper spelling: %s', (domain) => {
  for (const helper of ['forwardRef', 'acceptCallable']) {
    const project = new Project({ useInMemoryFileSystem: true });
    const file = project.createSourceFile(
      'Example.tsx',
      `
      function ${helper}<Ignored, Domain>(fn: (input: ${domain}) => unknown) { return fn; }
      export const Example = ${helper}<unknown, { fabricated: string }>((input) => <div />);
    `,
    );
    const parameter = file.getFirstDescendantByKindOrThrow(SyntaxKind.ArrowFunction).getParameters()[0]!;
    expect(parameter.getType().getText()).toBe(domain);
    const resolved = resolvePropsType(parameter);
    expect(resolved.type.getText()).toBe(domain);
    expect(resolved.type.getProperties()).toEqual([]);
    expect(resolved.typeNode).toBe(parameter);
  }
});

it.each(['forwardRef', 'acceptCallable'])(
  'retains the actual compiler-contextual generic callback contract for %s',
  (helper) => {
    const project = new Project({ useInMemoryFileSystem: true });
    const file = project.createSourceFile(
      'Example.tsx',
      `
      function ${helper}<Domain, Ignored>(fn: (input: Domain) => unknown) { return fn; }
      export const Example = ${helper}<{ label: string; children?: boolean }, { fabricated: number }>(
        (input) => <div>{input.label}</div>,
      );
    `,
    );
    const parameter = file.getFirstDescendantByKindOrThrow(SyntaxKind.ArrowFunction).getParameters()[0]!;
    const resolved = resolvePropsType(parameter);
    expect(resolved.type.getProperties().map((property) => property.getName())).toEqual(['label', 'children']);
    expect(resolved.type.getProperty('label')?.getTypeAtLocation(parameter).getText()).toBe('string');
    expect(resolved.typeNode).toBe(parameter);
  },
);

it('retains observed bindings without inventing an unused forwardRef generic domain', async () => {
  const { path } = fixture(`
    function forwardRef<Ignored, Domain>(fn: (input: any) => unknown) { return fn; }
    export const Example = forwardRef<unknown, { fabricated: string }>(
      ({ observed = 'initial' }) => <div>{observed}</div>,
    );
  `);
  for (const extract of [extractReactComponents, adapterReact]) {
    const component = (await extract([path])).components[0]!;
    expect(component.props.map((prop) => prop.name)).toEqual(['observed']);
    expect(component.props[0]).toMatchObject({ required: false, defaultValue: 'initial' });
    expect(component.sourceCandidates?.map((candidate) => candidate.name)).toEqual(['observed']);
    expect(component.sourceCandidates?.[0]?.facts?.sourceDefault?.expression).toBe("'initial'");
    expect(component.slots).toEqual([]);
  }
});

it('extracts actual compiler-contextual forwardRef inputs through both entry points', async () => {
  const { path } = fixture(`
    function forwardRef<Domain, Ignored>(fn: (input: Domain) => unknown) { return fn; }
    export const Example = forwardRef<{ label: string; children?: boolean }, { fabricated: number }>(
      (input) => <div>{input.label}</div>,
    );
  `);
  for (const extract of [extractReactComponents, adapterReact]) {
    const component = (await extract([path])).components[0]!;
    expect(component.props.map((prop) => prop.name)).toEqual(['label']);
    expect(component.sourceCandidates?.map((candidate) => candidate.name)).toEqual(['children', 'label']);
    expect(component.props[0]).toMatchObject({ type: 'string', required: true });
    expect(component.slots).toEqual([{ name: 'children', isDefault: true }]);
  }
});
