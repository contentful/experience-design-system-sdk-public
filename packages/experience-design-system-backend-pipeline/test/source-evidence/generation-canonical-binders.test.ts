import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import { createCapturedLocationBinder } from '../../src/persistence/src/session/repositories/captured-file-lookup.js';
import { bindSavedSourceReferences } from '../../src/persistence/src/session/repositories/source-reference-binding.js';
import { readCapturedSourceNode } from '../../src/source-evidence/captured-source-node.js';
import { SourceCapture } from '../../src/steps/extraction/source-evidence/types.js';
import { SourceFactLocation } from '../../src/steps/extraction/src/candidates/types.js';
import { SourceReferenceIndex } from '../../src/steps/extraction/src/types/source-references.js';

const text = 'export function Example() { return "😀"; }';
const textHash = createHash('sha256').update(text).digest('hex');
const files: SourceCapture['files'] = [
  {
    fileId: 'example',
    canonicalPath: '/example/Example.ts',
    displayPath: 'Example.ts',
    textHash,
    captured: { kind: 'full', text },
    roles: ['definition'],
    componentRefs: [],
  },
];
const location: SourceFactLocation = {
  fileId: null,
  canonicalPath: files[0]!.canonicalPath,
  textHash,
  startLine: 1,
  endLine: 1,
  startOffset: 0,
  endOffset: text.length,
  binding: 'verified',
};

it('retains canonical strict location results through an explicit authenticated binder callback', () => {
  const bind = createCapturedLocationBinder(files);
  const injected = createCapturedLocationBinder(bind);
  for (const change of [{}, { textHash: 'b'.repeat(64) }, { endOffset: text.length + 1 }, { startLine: 2 }]) {
    const input = { ...location, ...change };
    expect(injected(input)).toEqual(bind(input));
  }
});

it('retains complete reference outputs and omissions through the strict callback seam', () => {
  const index: SourceReferenceIndex = {
    schemaVersion: 1,
    semantics: 'lexical-reference-observations',
    componentDeclarationId: 'example',
    declaration: location,
    files: [],
    references: [],
    summaries: [],
    omissions: [],
    coverage: 'partial',
    limits: { maxNodes: 100, maxReferences: 100, maxDepth: 10 },
    used: { nodes: 1, references: 0, files: 0, depth: 0 },
  };
  const bind = createCapturedLocationBinder(files);
  for (const change of [{}, { textHash: 'b'.repeat(64) }, { endOffset: text.length + 1 }]) {
    const input = { ...index, declaration: { ...location, ...change } };
    expect(bindSavedSourceReferences(input, bind)).toEqual(bindSavedSourceReferences(input, files));
  }
});

it('retains exact full AST source and node identity through a unique-file lookup', () => {
  const projected = [{ canonicalPath: files[0]!.canonicalPath, textHash, content: text, partial: false }];
  const lookup = (path: string | null) => projected.find((file) => file.canonicalPath === path);
  const limits = { maxNodes: 100, maxDepth: 10 };
  const accepts = (node: ts.Node) => ts.isFunctionDeclaration(node);
  const expected = readCapturedSourceNode(location, projected, limits, accepts);
  expect(expected.status).toBe('ready');
  const actual = readCapturedSourceNode(location, lookup, limits, accepts);
  expect(actual.status).toBe(expected.status);
  if (actual.status === 'ready' && expected.status === 'ready') {
    expect(actual.source.text).toBe(expected.source.text);
    expect(actual.node.getText(actual.source)).toBe(expected.node.getText(expected.source));
  }
});

it.each([
  { endOffset: text.length + 1 },
  { textHash: 'b'.repeat(64) },
  { binding: 'unavailable' as const },
  { canonicalPath: '/example/missing.ts' },
])('retains canonical AST rejection for %j through the callback seam', (change) => {
  const projected = [{ canonicalPath: files[0]!.canonicalPath, textHash, content: text, partial: false }];
  const lookup = (path: string | null) => projected.find((file) => file.canonicalPath === path);
  const input = { ...location, ...change },
    limits = { maxNodes: 100, maxDepth: 10 };
  expect(readCapturedSourceNode(input, lookup, limits, ts.isFunctionDeclaration)).toEqual(
    readCapturedSourceNode(input, projected, limits, ts.isFunctionDeclaration),
  );
});

it('rejects a callback file with a foreign canonical path even when its bytes and hash match', () => {
  const foreign = { canonicalPath: '/example/Foreign.ts', textHash, content: text, partial: false };
  const limits = { maxNodes: 100, maxDepth: 10 };
  expect(readCapturedSourceNode(location, () => foreign, limits, ts.isFunctionDeclaration)).toEqual(
    readCapturedSourceNode(location, [foreign], limits, ts.isFunctionDeclaration),
  );
});
