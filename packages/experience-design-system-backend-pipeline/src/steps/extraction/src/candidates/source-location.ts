import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { Node, SourceFile } from 'ts-morph';
import type { SourceFactLocation } from './types.js';

export function sourceTextLocation(
  sourcePath: string,
  sourceText: string,
  range: { startLine: number; endLine: number; startOffset: number; endOffset: number },
): SourceFactLocation {
  return {
    fileId: null,
    canonicalPath: resolve(sourcePath),
    textHash: createHash('sha256').update(sourceText).digest('hex'),
    ...range,
    binding: 'unverified',
  };
}

const textHashes = new WeakMap<object, string>();
const lineRanges = new WeakMap<object, { startLine: number; endLine: number }>();

export function sourceFileTextHash(sourceFile: SourceFile): string {
  let hash = textHashes.get(sourceFile.compilerNode);
  if (!hash) {
    hash = createHash('sha256').update(sourceFile.getFullText()).digest('hex');
    textHashes.set(sourceFile.compilerNode, hash);
  }
  return hash;
}

export function nodeLineRange(node: Node): { startLine: number; endLine: number } {
  let range = lineRanges.get(node.compilerNode);
  if (!range) {
    range = { startLine: node.getStartLineNumber(), endLine: node.getEndLineNumber() };
    lineRanges.set(node.compilerNode, range);
  }
  return range;
}

export function sourceLocation(declaration: Node): SourceFactLocation {
  const sourceFile = declaration.getSourceFile();
  return {
    fileId: null,
    canonicalPath: resolve(sourceFile.getFilePath()),
    textHash: sourceFileTextHash(sourceFile),
    ...nodeLineRange(declaration),
    startOffset: declaration.getStart(),
    endOffset: declaration.getEnd(),
    binding: 'unverified',
  };
}
