import { sep } from 'node:path';
import type { Project } from 'ts-morph';
import ts from 'typescript';
import { registerOperationCache } from '../../../../helpers/operation-caches.js';

type CreateSourceFile = (
  fileName: string,
  settings: ts.CompilerOptions,
  snapshot: ts.IScriptSnapshot,
  scriptKind: ts.ScriptKind | undefined,
) => ts.SourceFile;

const parsed = new Map<string, ts.SourceFile>();
registerOperationCache(() => parsed.clear());

const affectingOptions = (ts as unknown as { sourceFileAffectingCompilerOptions?: readonly { name: string }[] })
  .sourceFileAffectingCompilerOptions;

function settingsKey(settings: ts.CompilerOptions): string {
  if (!Array.isArray(affectingOptions)) return JSON.stringify(settings);
  return JSON.stringify(affectingOptions.map(({ name }) => settings[name] ?? null));
}

function cacheable(fileName: string, libFolderPath: string): boolean {
  if (!fileName.endsWith('.d.ts')) return false;
  return fileName.startsWith(libFolderPath + '/') || fileName.split(/[\\/]/).includes('node_modules');
}

export function reuseDeclarationSources(project: Project, libFolderPath: string): boolean {
  const registry = (
    project as unknown as {
      _context?: { compilerFactory?: { documentRegistry?: { createOrUpdateSourceFile?: CreateSourceFile } } };
    }
  )._context?.compilerFactory?.documentRegistry;
  const create = registry?.createOrUpdateSourceFile;
  if (!registry || typeof create !== 'function') return false;
  const libFolder = libFolderPath.split(sep).join('/');
  // Optional speedup only: reuses parsed lib and node_modules .d.ts files.
  // Nothing depends on it; drop this hook if a ts-morph or TypeScript upgrade breaks it.
  registry.createOrUpdateSourceFile = (fileName, settings, snapshot, scriptKind) => {
    if (!cacheable(fileName, libFolder) || typeof snapshot?.getText !== 'function')
      return create.call(registry, fileName, settings, snapshot, scriptKind);
    const text = snapshot.getText(0, snapshot.getLength());
    const key = [fileName, ts.version, scriptKind ?? '', settingsKey(settings)].join('\0');
    const hit = parsed.get(key);
    if (hit?.text === text) return hit;
    const file = create.call(registry, fileName, settings, snapshot, scriptKind);
    if (file?.kind === ts.SyntaxKind.SourceFile) parsed.set(key, file);
    return file;
  };
  return true;
}
