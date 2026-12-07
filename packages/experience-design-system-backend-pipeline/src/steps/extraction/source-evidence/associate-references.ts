import ts from 'typescript';
import { resolveSourceSymbolDeclarations } from './resolve-symbol-declarations.js';
import type {
  CapturedSourceFile,
  CapturedCompilerContext,
  SourceCaptureDiagnostic,
  SourceResolution,
} from './types.js';

export interface CapturedReferenceStore {
  files(): Iterable<CapturedSourceFile>;
  analyzedFiles?(): Iterable<CapturedSourceFile>;
  get(path: string): CapturedSourceFile | undefined;
  byId(id: string): CapturedSourceFile | undefined;
  save(file: CapturedSourceFile): void;
}

export interface CapturedReferenceOptions {
  resolution: { find(predicate: (edge: SourceResolution) => boolean): SourceResolution | undefined };
  onDiagnostic?: (diagnostic: SourceCaptureDiagnostic) => void;
  compilerContexts: Iterable<CapturedCompilerContext>;
  componentPaths: Iterable<[string, readonly { componentId: string; name: string }[]]>;
  checkBudget: () => boolean;
  maxNodes: number;
  recordNodes: (nodes: number) => void;
}

export function associateCapturedReferences(
  options: CapturedReferenceOptions & { files: CapturedSourceFile[] },
): SourceCaptureDiagnostic[] {
  const files = new Map(
    options.files
      .filter((file) => file.captured.kind === 'full' && /\.[cm]?[jt]sx?$/.test(file.canonicalPath))
      .map((file) => [file.canonicalPath, file]),
  );
  const first = new Map<string, CapturedSourceFile>();
  for (const file of options.files) if (!first.has(file.canonicalPath)) first.set(file.canonicalPath, file);
  const byId = new Map(options.files.map((file) => [file.fileId, file]));
  return associateCapturedReferencesFromStore({
    ...options,
    store: {
      files: () => options.files,
      analyzedFiles: () => files.values(),
      get: (path) => files.get(path) ?? first.get(path),
      byId: (id) => byId.get(id),
      save: () => undefined,
    },
  });
}

export function associateCapturedReferencesFromStore(
  options: CapturedReferenceOptions & { store: CapturedReferenceStore },
): SourceCaptureDiagnostic[] {
  const diagnostics: SourceCaptureDiagnostic[] = [];
  const emit = (diagnostic: SourceCaptureDiagnostic) => {
    if (options.onDiagnostic) options.onDiagnostic(diagnostic);
    else diagnostics.push(diagnostic);
  };
  const eligible = (file: CapturedSourceFile | undefined): file is CapturedSourceFile =>
    !!file && file.captured.kind === 'full' && /\.[cm]?[jt]sx?$/.test(file.canonicalPath);
  const get = (path: string) => {
    const file = options.store.get(path);
    return eligible(file) ? file : undefined;
  };
  function* files() {
    for (const file of options.store.analyzedFiles?.() ?? options.store.files()) if (eligible(file)) yield file;
  }
  let nodes = 0,
    stopped = false;
  for (const context of options.compilerContexts) {
    const roots: string[] = [];
    for (const file of files()) if (file.compilerContextId === context.contextId) roots.push(file.canonicalPath);
    if (!roots.length || stopped) continue;
    const sourceFiles = new Map<string, ts.SourceFile>();
    const host: ts.CompilerHost = {
      getSourceFile: (path, version) => {
        const file = get(path);
        if (!options.checkBudget() || !file || file.captured.kind !== 'full') return undefined;
        let source = sourceFiles.get(path);
        if (!source) {
          source = ts.createSourceFile(path, file.captured.text, version, true);
          sourceFiles.set(path, source);
        }
        return source;
      },
      getDefaultLibFileName: () => '',
      writeFile: () => undefined,
      getCurrentDirectory: () => '',
      getDirectories: () => [],
      getCanonicalFileName: (path) => path,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      fileExists: (path) => !!get(path),
      readFile: (path) => {
        const file = get(path);
        return file?.captured.kind === 'full' ? file.captured.text : undefined;
      },
      resolveModuleNames: (names, containingFile) =>
        names.map((name) => {
          const from = get(containingFile);
          const edge = options.resolution.find((edge) =>
            Boolean(edge.fromFileId === from?.fileId && edge.specifier === name && edge.targetFileId),
          );
          const target = edge?.targetFileId ? options.store.byId(edge.targetFileId) : undefined;
          if (!target || !get(target.canonicalPath)) return undefined;
          return { resolvedFileName: target.canonicalPath, isExternalLibraryImport: false };
        }),
    };
    if (!options.checkBudget()) {
      stopped = true;
      break;
    }
    const program = ts.createProgram(roots, context.compilerOptions as ts.CompilerOptions, host);
    const checker = program.getTypeChecker();
    if (!options.checkBudget()) {
      stopped = true;
      break;
    }
    type Owner = { componentId: string; name: string };
    const declarations = new Map<ts.Declaration, Owner[]>();
    const resolveSymbol = (symbol: ts.Symbol | undefined): ts.Declaration[] =>
      resolveSourceSymbolDeclarations(checker, symbol);
    const add = (previous: CapturedSourceFile, owner: Owner, roles: string[], node?: ts.Node): void => {
      const file = get(previous.canonicalPath)!;
      let ref = file.componentRefs.find((ref) => ref.componentId === owner.componentId && ref.name === owner.name);
      if (!ref) {
        ref = { ...owner, roles: [] };
        file.componentRefs.push(ref);
      }
      ref.roles = [...new Set([...ref.roles, ...roles])].sort();
      file.roles = [...new Set([...file.roles, ...roles])].sort();
      if (node) {
        const source = node.getSourceFile();
        const startLine = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        const endLine = source.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        for (const role of roles) {
          const observation = { role, startLine, endLine };
          ref.observations ??= [];
          if (
            !ref.observations.some(
              (item) => item.role === role && item.startLine === startLine && item.endLine === endLine,
            )
          )
            ref.observations.push(observation);
        }
      }
      options.store.save(file);
    };
    for (const [path, owners] of options.componentPaths) {
      let file = get(path);
      const source = program.getSourceFile(path);
      if (!file || !source) continue;
      const module = checker.getSymbolAtLocation(source);
      const exports = module ? checker.getExportsOfModule(module) : [];
      for (const owner of owners) {
        file = get(path)!;
        const symbol =
          exports.find((symbol) => symbol.name === owner.name) ??
          checker.getSymbolsInScope(source, ts.SymbolFlags.Value).find((symbol) => symbol.name === owner.name) ??
          (owners.length === 1 ? exports.find((symbol) => symbol.name === 'default') : undefined);
        const resolved = resolveSymbol(symbol);
        if (!resolved.length) {
          const unresolved = file.componentRefs.find((ref) => ref.componentId === owner.componentId);
          if (unresolved) unresolved.roles = ['supplied-source'];
          if (!file.componentRefs.some((ref) => ref.roles.includes('definition')))
            file.roles = file.roles.filter((role) => role !== 'definition');
          options.store.save(file);
          emit({
            kind: 'parse',
            fileId: file.fileId,
            reason: `component-association-unresolved:${owner.componentId}`,
          });
          continue;
        }
        for (const declaration of resolved) {
          const definition = get(declaration.getSourceFile().fileName);
          if (!definition) continue;
          file = get(path)!;
          const before = file.componentRefs.find((ref) => ref.componentId === owner.componentId);
          if (definition.fileId !== file.fileId && before) {
            before.roles = before.roles.filter((role) => role !== 'definition');
            if (!file.componentRefs.some((ref) => ref.roles.includes('definition')))
              file.roles = file.roles.filter((role) => role !== 'definition');
            options.store.save(file);
          }
          add(file, owner, definition.fileId === file.fileId ? ['definition'] : ['binding']);
          add(definition, owner, ['definition'], declaration);
          const values = declarations.get(declaration) ?? [];
          values.push(owner);
          declarations.set(declaration, values);
        }
      }
    }
    for (const file of files()) {
      const source = program.getSourceFile(file.canonicalPath);
      if (!source || stopped) continue;
      const visit = (node: ts.Node): void => {
        if (stopped) return;
        if (++nodes > options.maxNodes || (nodes % 128 === 0 && !options.checkBudget())) {
          stopped = true;
          return;
        }
        if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
          const symbol = checker.getSymbolAtLocation(node);
          const targets = resolveSymbol(symbol);
          const owners = targets.flatMap((declaration) => declarations.get(declaration) ?? []);
          const isDeclaration = targets.some((declaration) => (declaration as ts.NamedDeclaration).name === node);
          if (!isDeclaration)
            for (const owner of owners) {
              const parent = node.parent;
              const binding =
                ts.isImportSpecifier(parent) ||
                ts.isImportClause(parent) ||
                ts.isNamespaceImport(parent) ||
                ts.isExportSpecifier(parent) ||
                (ts.isVariableDeclaration(parent) &&
                  parent.name === node &&
                  !!parent.initializer &&
                  (ts.isIdentifier(parent.initializer) || ts.isPropertyAccessExpression(parent.initializer)));
              const jsx =
                ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent) || ts.isJsxClosingElement(parent);
              const call = ts.isCallExpression(parent) && parent.expression === node;
              add(
                file,
                owner,
                binding
                  ? ['binding', 'reference']
                  : jsx
                    ? ['application', 'reference']
                    : call
                      ? ['caller', 'reference']
                      : ['reference'],
                node,
              );
            }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  options.recordNodes(Math.min(nodes, options.maxNodes));
  if (!options.checkBudget()) stopped = true;
  if (stopped) emit({ kind: 'budget', reason: 'reference-association-budget' });
  for (const [path] of options.componentPaths) {
    if (get(path)) continue;
    const captured = options.store.get(path);
    if (!captured || captured.captured.kind !== 'full') continue;
    for (const ref of captured.componentRefs) ref.roles = ['supplied-source'];
    captured.roles = [
      ...new Set([...captured.roles.filter((role) => role !== 'definition'), 'supplied-source']),
    ].sort();
    options.store.save(captured);
    emit({
      kind: 'parse',
      fileId: captured.fileId,
      reason: 'component-association-unsupported-or-unavailable',
    });
  }
  for (const file of options.store.files()) {
    file.componentRefs.sort((a, b) => a.componentId.localeCompare(b.componentId) || a.name.localeCompare(b.name));
    options.store.save(file);
  }
  return diagnostics;
}
