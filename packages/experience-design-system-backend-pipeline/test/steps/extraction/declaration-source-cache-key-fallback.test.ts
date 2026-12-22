import { afterEach, expect, it, vi } from 'vitest';
import { dirname } from 'node:path';
import { Project } from 'ts-morph';
import ts from 'typescript';
import {
  clearDeclarationSources,
  reuseDeclarationSources,
} from '../../../src/steps/extraction/src/compiler/declaration-source-cache.js';

vi.mock('typescript', async (importOriginal) => {
  const actual = (await importOriginal()) as { default: typeof ts };
  const stripped = new Proxy(actual.default, {
    get: (target, key) => (key === 'sourceFileAffectingCompilerOptions' ? undefined : Reflect.get(target, key)),
  });
  return { ...actual, default: stripped };
});

const libFolderPath = dirname(ts.sys.getExecutingFilePath());
afterEach(() => clearDeclarationSources());

function lib(target: ts.ScriptTarget) {
  const project = new Project({ compilerOptions: { target }, skipAddingFilesFromTsConfig: true, libFolderPath });
  expect(reuseDeclarationSources(project, libFolderPath)).toBe(true);
  project.createSourceFile('/virtual/index.ts', 'export const value = 1;\n');
  return project
    .getProgram()
    .compilerObject.getSourceFiles()
    .find((file) => file.fileName.endsWith('/lib.es5.d.ts'))!;
}

it('keys on all settings when TypeScript does not list the parse-affecting options', () => {
  expect(Reflect.get(ts, 'sourceFileAffectingCompilerOptions')).toBeUndefined();
  const first = lib(ts.ScriptTarget.ES5);
  expect(lib(ts.ScriptTarget.ES5) === first).toBe(true);
  expect(lib(ts.ScriptTarget.ESNext) === first).toBe(false);
});
