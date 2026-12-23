import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { prepareAnalysisRepresentationCandidates } from '@contentful/experience-design-system-types';
import { extractReactComponents } from '../../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { prepareSourcePropertyModels } from '../../../src/persistence/src/session/repositories/representation-candidates.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

const reactTypes = `
declare namespace React {
  type JSXElementConstructor<P> = (props: P) => ReactNode;
  interface ReactElement<P = any, T extends string | JSXElementConstructor<any> = string | JSXElementConstructor<any>> {
    type: T;
    props: P;
    key: string | null;
  }
  type ReactNode = ReactElement | string | number | boolean | null | undefined;
  type ComponentProps<T> = T extends JSXElementConstructor<infer P> ? P : never;
}
declare global {
  namespace JSX {
    interface Element extends React.ReactElement<any, any> {}
    interface IntrinsicElements { [name: string]: any }
  }
}
export = React;
`;

async function extract(source: string) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'element-props-')));
  roots.push(root);
  mkdirSync(join(root, 'node_modules/@types/react'), { recursive: true });
  writeFileSync(join(root, 'node_modules/@types/react/index.d.ts'), reactTypes);
  const path = join(root, 'Example.tsx');
  writeFileSync(path, source);
  const extraction = await extractReactComponents([path], undefined, { projectRoot: root });
  return extraction.components.find((component) => component.name === 'Example')!;
}

const source = `
import type { ComponentProps, ReactElement } from 'react';
function Button(props: { label: string }) { return <button>{props.label}</button>; }
type ButtonElement = ReactElement<ComponentProps<typeof Button>>;
export function Example(props: {
  icon?: ReactElement<{ name: 'check' | 'close'; size?: string }> | ReactElement<{ name: 'check' | 'close' }>[];
  actions?: ButtonElement | ButtonElement[];
  mark: JSX.Element;
  settings: { label: string; detail: { flag: boolean } };
  rows: Array<{ label: string; badge: ButtonElement }>;
}) {
  return <div>{props.icon}{props.actions}{props.mark}{props.settings.label}{props.rows.length}</div>;
}
`;

it('guesses element-typed props as slots and keeps data records as props', async () => {
  const component = await extract(source);
  expect(component.slots.map((slot) => slot.name).sort()).toEqual(['actions', 'icon', 'mark']);
  expect(component.props.map((prop) => prop.name).sort()).toEqual(['rows', 'settings']);
});

it('records element types as renderable source nodes, not element records', async () => {
  const component = await extract(source);
  for (const name of ['icon', 'actions', 'mark', 'rows']) {
    const nodes = component.sourceCandidates!.find((candidate) => candidate.name === name)!.facts!.sourceGraph!.nodes;
    expect(nodes.some((node) => node.kind === 'renderable')).toBe(true);
    expect(nodes.some((node) => node.fields?.some((field) => field.key === 'props'))).toBe(false);
  }
  const models = prepareSourcePropertyModels(component);
  for (const name of ['icon', 'actions', 'mark']) {
    const prepared = prepareAnalysisRepresentationCandidates(models.model(name)!);
    expect(prepared.status).toBe('prepared');
    expect(prepared.candidates.map((candidate) => candidate.strategy)).not.toContain('component-model');
  }
  expect(
    prepareAnalysisRepresentationCandidates(models.model('settings')!).candidates.map(
      (candidate) => candidate.strategy,
    ),
  ).toEqual(['component-model']);
});

it('keeps a local ReactElement look-alike as a record prop', async () => {
  const component = await extract(`
interface ReactElement { type: string; props: { label: string }; key: string | null }
type Chip = ReactElement;
export function Example(props: { chip: Chip | Chip[] }) { return <div>{props.chip ? 'chip' : null}</div>; }
`);
  expect(component.slots).toEqual([]);
  expect(component.props.map((prop) => prop.name)).toEqual(['chip']);
  const nodes = component.sourceCandidates!.find((candidate) => candidate.name === 'chip')!.facts!.sourceGraph!.nodes;
  expect(nodes.some((node) => node.kind === 'renderable')).toBe(false);
  expect(nodes.some((node) => node.fields?.some((field) => field.key === 'props'))).toBe(true);
});
