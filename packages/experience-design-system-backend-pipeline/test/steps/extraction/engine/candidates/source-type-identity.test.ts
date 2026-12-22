import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Project, ts } from 'ts-morph';
import { afterEach, expect, it } from 'vitest';
import { observeTypeProps } from '../../../../../src/steps/extraction/src/candidates/source-candidates.js';
import { extractComponents } from '../../../../../src/steps/extraction/src/controller/extract-components-endpoint.js';
import type { SourceTypeGraph } from '../../../../../src/steps/extraction/src/candidates/types.js';
import { validateSourceGraph } from '../../../../../../experience-design-system-types/src/property-contract/property-model.js';
import type { PropertySourceGraph } from '../../../../../../experience-design-system-types/src/property-contract/property-model.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function graphs(source: string, props: Array<{ name: string; required: boolean }>): Map<string, SourceTypeGraph> {
  const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { target: ts.ScriptTarget.ESNext } });
  const file = project.createSourceFile('/example.ts', source);
  const observations = observeTypeProps(
    file.getTypeAliasOrThrow('Props').getType(),
    props.map((prop) => ({ ...prop, type: 'unknown' })),
    '/example.ts',
  );
  return new Map(observations.map((observation) => [observation.name, observation.fact!.sourceGraph!]));
}

const root = (graph: SourceTypeGraph) => graph.nodes.find((node) => node.id === graph.rootId)!;

it('gives the same type one content identity across props whatever their requiredness', () => {
  const built = graphs(`type Size = 'sm' | 'md'; type Props = { a: Size; b?: Size; c: 'sm' | 'lg' };`, [
    { name: 'a', required: true },
    { name: 'b', required: false },
    { name: 'c', required: true },
  ]);
  const [a, b, c] = ['a', 'b', 'c'].map((name) => root(built.get(name)!));
  expect(a!.compilerIdentity?.typeId).toMatch(/^[a-f0-9]{64}$/);
  expect(b!.compilerIdentity?.typeId).toBe(a!.compilerIdentity?.typeId);
  expect([a!.required, b!.required]).toEqual([true, false]);
  expect(c!.compilerIdentity?.typeId).not.toBe(a!.compilerIdentity?.typeId);
  expect(a!.id).not.toBe(b!.id);
  for (const graph of built.values()) expect(validateSourceGraph(graph as PropertySourceGraph)).toEqual([]);
});

it('keys unique-symbol members by their computed name instead of the compiler counter', () => {
  const built = graphs(`type Props = { tone: 'info' | (string & {}) };`, [{ name: 'tone', required: true }]);
  const keys = built.get('tone')!.nodes.flatMap((node) => node.fields?.map((field) => field.key) ?? []);
  expect(keys).toContain('[Symbol.iterator]');
  expect(keys.filter((key) => key.startsWith('__@'))).toEqual([]);
  expect(JSON.stringify(built.get('tone'))).not.toMatch(/__@iterator@\d+/);
});

it('hashes a recursive type through its back reference', () => {
  const built = graphs(`type Tree = { label: string; children?: Tree[] }; type Props = { tree: Tree };`, [
    { name: 'tree', required: true },
  ]);
  const graph = built.get('tree')!;
  const reference = graph.nodes.find((node) => node.kind === 'reference')!;
  const target = graph.nodes.find((node) => node.id === reference.alternatives?.[0]);
  expect(target?.id).toBe(graph.rootId);
  expect(new Set(graph.nodes.map((node) => node.compilerIdentity?.typeId)).size).toBe(graph.nodes.length);
  expect(validateSourceGraph(graph as PropertySourceGraph)).toEqual([]);
});

it('builds the same node ids for the same source in two locations and across runs', async () => {
  const files = {
    'src/Alert.tsx': `import type { Tone } from './tone';
export interface AlertProps { tone: Tone | (string & {}); label?: string; tree?: Tree }
export interface Tree { name: string; children?: Tree[] }
export function Alert(props: AlertProps) { return <div>{props.label}</div>; }`,
    'src/tone.ts': `export type Tone = 'info' | 'warning';`,
    'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx', strict: true } }),
  };
  const template = mkdtempSync(join(tmpdir(), 'source-type-identity-'));
  roots.push(template);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(template, path, '..'), { recursive: true });
    writeFileSync(join(template, path), text);
  }
  const identities = async (): Promise<unknown> => {
    const location = realpathSync(mkdtempSync(join(tmpdir(), 'source-type-identity-copy-')));
    roots.push(location);
    cpSync(template, location, { recursive: true });
    const result = await extractComponents({
      filePaths: [join(location, 'src/Alert.tsx'), join(location, 'src/tone.ts')],
      projectRoot: location,
      opts: { evidenceFilePaths: [] },
    });
    const graphsByProp = result.components.flatMap((component) =>
      (component.sourceCandidates ?? []).flatMap((candidate) =>
        candidate.facts?.sourceGraph ? [[candidate.name, candidate.facts.sourceGraph] as const] : [],
      ),
    );
    expect(graphsByProp.map(([name]) => name).sort()).toEqual(['label', 'tone', 'tree']);
    return graphsByProp.map(([name, graph]) => [
      name,
      graph.rootId,
      graph.nodes.map((node) => [node.id, node.compilerIdentity?.typeId]),
    ]);
  };
  const first = await identities();
  expect(await identities()).toEqual(first);
}, 60_000);
