import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createCapturedLocationBinder } from '../../src/persistence/src/session/repositories/captured-file-lookup.js';
import { bindSavedSourceReferences } from '../../src/persistence/src/session/repositories/source-reference-binding.js';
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
