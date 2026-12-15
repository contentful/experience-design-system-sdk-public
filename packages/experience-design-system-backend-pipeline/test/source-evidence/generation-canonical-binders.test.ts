import { afterEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ts from 'typescript';
import { createCapturedLocationBinder } from '../../src/persistence/src/session/repositories/captured-file-lookup.js';
import { bindSavedSourceReferences } from '../../src/persistence/src/session/repositories/source-reference-binding.js';
import { readCapturedSourceNode } from '../../src/source-evidence/captured-source-node.js';
import { validateSavedInputOutput } from '../../src/persistence/src/session/repositories/input-output-binding.js';
import { validateSavedFieldReplay } from '../../src/persistence/src/session/repositories/field-replay-binding.js';
import { bindSourceCandidatesToCapture } from '../../src/steps/extraction/src/candidates/bind-source-candidates.js';
import { fieldReplayIdentity } from '../../src/steps/extraction/src/types/field-replay.js';
import { GenerationCapturedSource } from '../../src/source-evidence/generation-captured-source/index.js';
import { createGenerationHashBindings } from '../../src/source-evidence/generation-captured-source/hash-lookup.js';
import {
  beginCapturedSource,
  openCapturedSource,
} from '../../src/persistence/src/session/repositories/source-evidence-store/index.js';
import {
  openPipelineDb,
  getOrCreateSession,
  createStep,
  updateStep,
} from '../../src/persistence/src/session/repositories/db.js';
import type { CompletedSourceEvidence } from '../../src/persistence/src/session/repositories/db.js';
import { captureSourceEvidence } from '../../src/steps/extraction/source-evidence/capture.js';
import { extractReactComponents } from '../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { SourceInputOutputEvidence } from '../../src/steps/extraction/src/types/source-input-output.js';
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
const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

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
    limits: { maxNodes: 100, maxReferences: 100, maxFiles: 100, maxDepth: 10 },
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

it.each([true, false])(
  'retains every flow location and incomplete summaries with component bound %s',
  (componentBound) => {
    const destination = { kind: 'intrinsic' as const, name: 'div', inputName: 'label', declarationId: null, location };
    const evidence: SourceInputOutputEvidence = {
      schemaVersion: 2,
      semantics: 'bounded-source-dependencies',
      componentDeclarationId: 'example',
      coverage: 'partial',
      inputs: [{ name: 'label', rootSymbolId: 'root', declaration: location, parameterIndex: 0, inputPath: ['label'] }],
      witnesses: [
        {
          id: 'witness',
          inputName: 'label',
          inputPath: ['label'],
          rootSymbolId: 'root',
          kind: 'returned-value',
          context: 'returned',
          location,
          destination,
          enclosing: [destination],
          via: [location],
          conditions: [],
          strength: 'exact',
          reasons: [],
        },
      ],
      summaries: [
        { inputName: 'label', state: 'positive', scope: 'component-return', witnessIds: ['witness'], reasons: [] },
      ],
      omissions: [{ reason: 'example', location }],
      used: { nodes: 1, maxDepth: 0, witnesses: 1 },
    };
    const saved = { readiness: 'ready', envelope: { capture: { files } } } as CompletedSourceEvidence;
    for (const textHash of [location.textHash, 'b'.repeat(64)]) {
      const input = { ...evidence, inputs: [{ ...evidence.inputs[0]!, declaration: { ...location, textHash } }] };
      expect(
        validateSavedInputOutput(
          input,
          { readiness: 'ready', bindLocation: createCapturedLocationBinder(files) },
          componentBound,
        ),
      ).toEqual(validateSavedInputOutput(input, saved, componentBound));
    }
  },
);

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

it('replays exact paired field claims and rejects fabricated comparisons without a closure sidecar', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'generation-field-callback-'));
  directories.push(directory);
  const path = join(directory, 'Example.tsx');
  writeFileSync(
    path,
    'export function Example(props: { data: { alpha: string; beta: string } }) { const next = { ...props.data, alpha: "fixed" }; return next.alpha; }',
  );
  const component = (
    await extractReactComponents([path], undefined, {
      projectRoot: directory,
      componentObservationLimits: { maxNodes: 1000 },
    })
  ).components[0]!;
  const capture = await captureSourceEvidence({ projectRoot: directory, filePaths: [path] });
  const bound = bindSourceCandidatesToCapture([component], capture.files)[0]!;
  delete bound.componentFacts!.sourceClosure;
  const semantics = bound.componentFacts!.sourceObservations!.fieldSemantics!;
  const db = openPipelineDb(join(directory, 'pipeline.db'));
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const extractionStepId = createStep(db, sessionId, 'analyze extract', {});
  const writer = beginCapturedSource(db, { sessionId, extractionStepId });
  const descriptor = writer.finalize({
    capture: writer.encode(capture),
    observations: writer.encode({ accepted: [], rejected: [] }),
    extractionByteBinding: capture.extractionByteBinding,
  });
  writer.publish(descriptor, (handle) =>
    updateStep(
      db,
      extractionStepId,
      'complete',
      {
        sourceEnvelopeId: handle.envelopeId,
        sourceEnvelopeDigest: handle.digest,
        sourceExtractionStepId: String(extractionStepId),
      },
      undefined,
      { withinTransaction: true },
    ),
  );
  const opened = openCapturedSource(db, sessionId, descriptor.handle);
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  const source = new GenerationCapturedSource(opened.authority),
    disk = createGenerationHashBindings(opened.authority, { storageDirectory: directory });
  const lookup = (canonicalPath: string | null) => source.replayFile(canonicalPath, 8 * 1024 * 1024);
  try {
    writeFileSync(path, 'example live edit');
    const checked = validateSavedFieldReplay(semantics, lookup);
    expect(checked).toEqual(validateSavedFieldReplay(semantics, capture.files));
    expect(checked.relationalReplay?.status).toBe('matched');
    const forged = structuredClone(semantics),
      replay = forged.relationalReplay!;
    replay.results[0]!.valueComparison = { left: 'f'.repeat(64), right: 'f'.repeat(64) };
    replay.identity = fieldReplayIdentity(replay);
    const rejected = validateSavedFieldReplay(forged, lookup);
    expect(rejected).toEqual(validateSavedFieldReplay(forged, capture.files));
    expect(rejected.relationalReplay?.status).toBe('mismatch');
    expect(validateSavedFieldReplay(semantics, () => undefined)).toEqual(validateSavedFieldReplay(semantics, []));
    const { bindSourceCandidatesWithBindings } =
      await import('../../src/steps/extraction/src/candidates/bind-source-candidates.js');
    expect(bindSourceCandidatesWithBindings([component], disk)).toEqual(
      bindSourceCandidatesToCapture([component], capture.files),
    );
    updateStep(db, extractionStepId, 'complete', {
      sourceEnvelopeId: descriptor.handle.envelopeId,
      sourceEnvelopeDigest: 'b'.repeat(64),
      sourceExtractionStepId: String(extractionStepId),
    });
    expect(() => disk.candidate.captured.get(capture.files[0]!.canonicalPath)).toThrow(/stale/i);
    expect(() => lookup(capture.files[0]!.canonicalPath)).toThrow(/stale/i);
  } finally {
    disk.close();
    await source.drain();
    db.close();
  }
});

it('rejects a callback file with a foreign canonical path even when its bytes and hash match', () => {
  const foreign = { canonicalPath: '/example/Foreign.ts', textHash, content: text, partial: false };
  const limits = { maxNodes: 100, maxDepth: 10 };
  expect(readCapturedSourceNode(location, () => foreign, limits, ts.isFunctionDeclaration)).toEqual(
    readCapturedSourceNode(location, [foreign], limits, ts.isFunctionDeclaration),
  );
});
