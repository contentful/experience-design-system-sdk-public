import { Node, type Type } from 'ts-morph';
import { sourceLocation } from './source-location.js';
import type { SourceFactLocation, SourceTypeNode } from './types.js';

const MAX_VISITED_TYPES = 64;
const REACT_TYPES_PATH = /\/node_modules\/(?:@types\/react|react)\//;

export function reactElementDeclaration(type: Type): Node | undefined {
  const pending = [type];
  const seen = new Set<unknown>();
  while (pending.length && seen.size < MAX_VISITED_TYPES) {
    const current = pending.pop()!;
    if (seen.has(current.compilerType)) continue;
    seen.add(current.compilerType);
    for (const declaration of current.getSymbol()?.getDeclarations() ?? [])
      if (
        Node.isInterfaceDeclaration(declaration) &&
        declaration.getName() === 'ReactElement' &&
        REACT_TYPES_PATH.test(declaration.getSourceFile().getFilePath().replaceAll('\\', '/'))
      )
        return declaration;
    pending.push(...(current.getTargetType() ?? current).getBaseTypes());
  }
  return undefined;
}

export function renderableSourceContract(
  syntax: Node | null,
  type?: Type,
): { contract: NonNullable<SourceTypeNode['renderContract']>; declarations: SourceFactLocation[] } | undefined {
  const pending = syntax ? [syntax] : [];
  const seen = new Set<Node>();
  const declarations: SourceFactLocation[] = [];
  while (pending.length && seen.size < MAX_VISITED_TYPES) {
    const node = pending.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    if (Node.isParenthesizedTypeNode(node)) {
      pending.push(node.getTypeNode());
      continue;
    }
    if (!Node.isTypeReference(node)) continue;
    const symbol = node.getTypeName().getSymbol();
    const resolved = symbol?.getAliasedSymbol() ?? symbol;
    for (const declaration of resolved?.getDeclarations() ?? []) {
      if (!Node.isTypeAliasDeclaration(declaration) && !Node.isInterfaceDeclaration(declaration)) continue;
      declarations.push(sourceLocation(declaration));
      const name = declaration.getName();
      const path = declaration.getSourceFile().getFilePath().replaceAll('\\', '/');
      if (['ReactNode', 'ReactElement'].includes(name) && REACT_TYPES_PATH.test(path))
        return {
          contract: {
            framework: 'react',
            exportName: name as 'ReactNode' | 'ReactElement',
            declaration: sourceLocation(declaration),
          },
          declarations,
        };
      if (Node.isTypeAliasDeclaration(declaration)) {
        const alias = declaration.getTypeNode();
        if (alias) pending.push(alias);
      }
    }
  }
  const element = type?.isObject() ? reactElementDeclaration(type) : undefined;
  return element
    ? {
        contract: { framework: 'react', exportName: 'ReactElement', declaration: sourceLocation(element) },
        declarations: [...declarations, sourceLocation(element)],
      }
    : undefined;
}
