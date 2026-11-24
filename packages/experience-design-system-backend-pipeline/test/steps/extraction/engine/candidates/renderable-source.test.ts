import { expect, it } from 'vitest';
import { Project } from 'ts-morph';
import { captureNativeSource } from '../../../../../src/steps/extraction/src/candidates/native-source.js';

it('retains a bound framework renderable alias in nested data when checker resolution erases it', () => {
  const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { types: [] } });
  project.createSourceFile(
    '/node_modules/@types/react/index.d.ts',
    'declare namespace React { type ReactNode = string | UnresolvedRuntimeValue; }',
  );
  const file = project.createSourceFile(
    '/example.ts',
    'type Props = { entries: { heading: string; body: React.ReactNode }[] };',
  );
  const declaration = file.getTypeAliasOrThrow('Props');
  const { graph } = captureNativeSource(declaration.getType(), declaration, true, ['data']);
  expect(graph.nodes.find((node) => node.keyPath.at(-1) === 'body')).toMatchObject({
    kind: 'renderable',
    typeText: 'React.ReactNode',
  });
});

it('does not reinterpret a local same-name alias or arbitrary unknown value as renderable content', () => {
  const project = new Project({ useInMemoryFileSystem: true });
  const file = project.createSourceFile(
    '/example.ts',
    'type ReactNode = MissingType; type Props = { body: ReactNode; other: any };',
  );
  const declaration = file.getTypeAliasOrThrow('Props');
  const { graph } = captureNativeSource(declaration.getType(), declaration, true, ['data']);
  expect(graph.nodes.some((node) => node.kind === 'renderable')).toBe(false);
  expect(graph.coverage).toBe('partial');
});
