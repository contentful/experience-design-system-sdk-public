import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Project } from 'ts-morph';
import ts from 'typescript';
import {
  clearDeclarationSources,
  reuseDeclarationSources,
} from '../../../src/steps/extraction/src/compiler/declaration-source-cache.js';

const cacheModule = '../../../src/steps/extraction/src/compiler/declaration-source-cache.js';

const libFolderPath = dirname(ts.sys.getExecutingFilePath());
let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'declaration-source-cache-'));
  await write('package.json', JSON.stringify({ name: 'fixture' }));
  await write('tsconfig.json', JSON.stringify({ compilerOptions: { jsx: 'react-jsx', strict: true } }));
  await write('node_modules/@types/tone/index.d.ts', 'declare type Tone = "neutral" | "accent";\n');
  await write(
    'src/Badge.tsx',
    'export interface BadgeProps { tone: Tone; label: string; }\nexport function Badge({ label }: BadgeProps) { return <span>{label}</span>; }\n',
  );
});
afterEach(() => clearDeclarationSources());
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(path: string, content: string) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

function program(hooked = true, options: ts.CompilerOptions = {}) {
  const project = new Project({
    compilerOptions: {
      ...options,
      jsx: ts.JsxEmit.ReactJSX,
      strict: true,
      types: ['tone'],
      typeRoots: [join(root, 'node_modules/@types')],
    },
    skipAddingFilesFromTsConfig: true,
    libFolderPath,
  });
  const reused = hooked && reuseDeclarationSources(project, libFolderPath);
  project.addSourceFileAtPath(join(root, 'src/Badge.tsx'));
  const compiler = project.getProgram().compilerObject;
  const file = (suffix: string) => compiler.getSourceFiles().find((source) => source.fileName.endsWith(suffix))!;
  return {
    reused,
    compiler,
    lib: file('/lib.es5.d.ts'),
    types: file('/tone/index.d.ts'),
    source: file('/src/Badge.tsx'),
  };
}

it('reuses parsed lib and node_modules declarations across programs but parses sources fresh', () => {
  const first = program();
  const second = program();
  expect(first.reused).toBe(true);
  expect(second.lib === first.lib).toBe(true);
  expect(second.types === first.types).toBe(true);
  expect(second.source === first.source).toBe(false);
  expect(ts.getPreEmitDiagnostics(second.compiler).map((diagnostic) => diagnostic.messageText)).toEqual(
    ts.getPreEmitDiagnostics(first.compiler).map((diagnostic) => diagnostic.messageText),
  );
});

it('parses again after the cache is cleared or the declaration changes', async () => {
  const first = program();
  clearDeclarationSources();
  const cleared = program();
  expect(cleared.lib === first.lib).toBe(false);
  await write('node_modules/@types/tone/index.d.ts', 'declare type Tone = "neutral" | "accent" | "muted";\n');
  const changed = program();
  expect(changed.lib === cleared.lib).toBe(true);
  expect(changed.types === cleared.types).toBe(false);
  expect(changed.types.text).toContain('muted');
});

it('parses again when a parse-affecting option differs', () => {
  const first = program(true, { target: ts.ScriptTarget.ES5 });
  expect(program(true, { target: ts.ScriptTarget.ES5 }).lib === first.lib).toBe(true);
  expect(program(true, { target: ts.ScriptTarget.ESNext }).lib === first.lib).toBe(false);
  expect(
    program(true, { target: ts.ScriptTarget.ES5, moduleResolution: ts.ModuleResolutionKind.Bundler }).lib === first.lib,
  ).toBe(false);
});

it('clears the cache when the exported extractComponents finishes', async () => {
  const { extractComponents } = await import('../../../src/index.js');
  const before = program();
  await extractComponents({ filePaths: [join(root, 'src/Badge.tsx')], projectRoot: root });
  expect(program().lib === before.lib).toBe(false);
}, 60000);

it('falls back to normal parsing when the registry hook is missing', () => {
  const project = new Project({ skipAddingFilesFromTsConfig: true, libFolderPath });
  const registry = (project as unknown as { _context: { compilerFactory: { documentRegistry: object } } })._context
    .compilerFactory.documentRegistry;
  Object.defineProperty(registry, 'createOrUpdateSourceFile', { value: undefined });
  expect(reuseDeclarationSources(project, libFolderPath)).toBe(false);
  expect(reuseDeclarationSources({} as Project, libFolderPath)).toBe(false);
  const unhooked = program(false);
  expect(unhooked.reused).toBe(false);
  const hooked = program();
  const messages = (compiler: ts.Program) =>
    ts
      .getPreEmitDiagnostics(compiler)
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  expect(messages(unhooked.compiler)).toEqual(messages(hooked.compiler));
});

it('extracts the same components with and without the hook', async () => {
  const input = { filePaths: [join(root, 'src/Badge.tsx')], projectRoot: root };
  const serialize = (value: unknown) => JSON.stringify(value, (key, entry) => (key === 'discoveryMs' ? 0 : entry));
  const { extractComponents } =
    await import('../../../src/steps/extraction/src/controller/extract-components-endpoint.js');
  const hooked = serialize(await extractComponents(input));
  vi.resetModules();
  vi.doMock(cacheModule, () => ({
    reuseDeclarationSources: () => false,
    clearDeclarationSources: () => undefined,
  }));
  const stubbed = await import('../../../src/steps/extraction/src/controller/extract-components-endpoint.js');
  expect(serialize(await stubbed.extractComponents(input))).toBe(hooked);
  vi.doUnmock(cacheModule);
}, 60000);
