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
  ['ReactNode', ['unusual']],
  ['ReactNode[]', ['title', 'unusual']],
  ['Array<ReactNode>', ['title', 'unusual']],
  ['ReactElement<string>', ['title', 'unusual']],
  ['{ value: ReactElement<string> }', ['title', 'unusual']],
  ['{ value: ReactElement<string> }[]', ['title', 'unusual']],
])('guesses node-typed inputs as slots and keeps their source evidence: %s', async (type, slotNames) => {
  const { path } = fixture(`
      export function Example(props: { title: ${type}; unusual: ${type}; count: number }) {
        return <div>{props.title}{props.unusual}{props.count}</div>;
      }
    `);
  for (const extract of [extractReactComponents, adapterReact]) {
    const component = (await extract([path])).components[0]!;
    expect(component.props.map((prop) => prop.name)).toEqual(
      ['count', 'title', 'unusual'].filter((name) => !slotNames.includes(name)),
    );
    expect(component.slots).toEqual(slotNames.map((name) => ({ name, isDefault: false })));
    for (const name of ['title', 'unusual']) {
      expect(component.sourceCandidates?.find((candidate) => candidate.name === name)).toMatchObject({
        declaredRequired: true,
        projection: { kind: slotNames.includes(name) ? 'slot' : 'prop' },
      });
      expect(
        component.componentFacts?.sourceObservations?.inputOutput?.witnesses.some(
          (witness) => witness.inputName === name,
        ),
      ).toBe(true);
    }
  }
});

it('keeps resolved nested fields and defaults as evidence when a renderable spelling guesses a slot', async () => {
  const { path } = fixture(`
    type ReactElement<T> = { value: T };
    export function Example({ payload = { label: 'initial', view: { value: 'fixed' } } }: {
      payload?: { label: string; view: ReactElement<string> }
    }) { return <div>{payload.label}</div>; }
  `);
  const component = (await extractReactComponents([path])).components[0]!;
  expect(component.props).toEqual([]);
  expect(component.slots).toEqual([{ name: 'payload', isDefault: false }]);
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

it('turns render props into slots named after the rendered part and keeps other function props', async () => {
  const { path } = fixture(`
    import type { ReactNode } from 'react';
    export interface PanelProps {
      title: string;
      header?: string;
      renderHeader: () => ReactNode;
      renderFooter?: () => ReactNode;
      onSelect: (id: string) => void;
    }
    export function Panel({ title, renderHeader, renderFooter, onSelect }: PanelProps) {
      return <section onClick={() => onSelect(title)}>{renderHeader()}{renderFooter?.()}</section>;
    }
  `);
  for (const extract of [extractReactComponents, adapterReact]) {
    const component = (await extract([path])).components[0]!;
    expect(component.props.map((prop) => prop.name)).toEqual(['onSelect', 'title']);
    expect(component.slots).toEqual([
      { name: 'footer', isDefault: false },
      { name: 'header', isDefault: false },
    ]);
  }
});

it('matches the earlier children slots for never-typed and forwardRef-wrapped children', async () => {
  const { path } = fixture(`
    import { forwardRef, type ReactNode } from 'react';
    type ExpandProps<T> = T & { className?: string };
    export function Divider({ label }: { label: string; children?: never }) {
      return <hr aria-label={label} />;
    }
    export interface RuleProps { label: string; children?: never }
    export function Rule({ label }: RuleProps) {
      return <hr aria-label={label} />;
    }
    export interface CardProps { heading: string; children?: ReactNode }
    export const Card = forwardRef<HTMLDivElement, ExpandProps<CardProps>>(function Card({ heading, children }, ref) {
      return <div ref={ref}><h2>{heading}</h2>{children}</div>;
    });
    export const Tag = forwardRef<HTMLSpanElement, ExpandProps<{ text: string }>>(function Tag({ text }, ref) {
      return <span ref={ref}>{text}</span>;
    });
  `);
  const components = (await extractReactComponents([path])).components;
  const slotsByName = Object.fromEntries(components.map((component) => [component.name, component.slots]));
  expect(slotsByName).toEqual({
    Card: [{ name: 'children', isDefault: true }],
    Divider: [],
    Rule: [{ name: 'children', isDefault: true }],
    Tag: [],
  });
  for (const component of components) {
    expect(component.props.some((prop) => prop.name === 'children')).toBe(false);
  }
});
