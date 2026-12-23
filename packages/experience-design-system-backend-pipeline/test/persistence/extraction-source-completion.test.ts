import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as completion from '../../src/persistence/src/session/repositories/extraction-source-completion.js';
import { bindSourceCandidatesWithBindings } from '../../src/steps/extraction/src/candidates/bind-source-candidates.js';
import { createCapturedLocationBinder } from '../../src/persistence/src/session/repositories/captured-file-lookup.js';
import { bindSavedSourceReferences } from '../../src/persistence/src/session/repositories/source-reference-binding.js';
import { readComponentFacts } from '../../src/persistence/src/session/repositories/component-facts-validation.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { createStep, getOrCreateSession, openPipelineDb } from '../../src/persistence/src/session/repositories/db.js';
import { publishCapturedExtraction, readSavedSource, type CapturedExtraction } from '../helpers/captured-extraction.js';
import { openCapturedSource } from '../../src/persistence/src/session/repositories/source-evidence-store/reader.js';
import { withCapturedProjectionReference } from '../../src/source-evidence/with-captured-projection-reference.js';
import { writeIndexedEvidence } from '../../src/source-evidence/indexed-evidence/write.js';
import {
  bindSourceCandidatesToCapture,
  canonicalSourceFactPath,
} from '../../src/steps/extraction/src/candidates/bind-source-candidates.js';
import { captureSourceEvidence } from '../../src/steps/extraction/source-evidence/capture.js';
import { extractReactComponents } from '../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import {
  expandStoredReferenceIndex,
  mapReferenceIndexLocations,
  storedReferenceIndex,
  type StoredSourceReferenceIndex,
} from '../../src/steps/extraction/src/types/source-references.js';
import { readSourceInventory } from '../../src/steps/extraction/source-evidence/discovery-validation.js';
import {
  readSourceReferences,
  readStoredSourceReferences,
} from '../../src/steps/extraction/src/component-facts/source-reference-validation.js';
import { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';
import { SourceCapture } from '../../src/steps/extraction/source-evidence/types.js';
import { SourceClosureCaptureBinding } from '../../src/steps/extraction/source-closure/source-evidence.js';

type Input = CapturedExtraction & completion.ExtractionSourceCompletionInput;
const identity: SourceClosureCaptureBinding = {
  captureId: 'capture-example',
  captureDigest: 'capture-digest-example',
  envelopeId: 'envelope-example',
  envelopeDigest: 'envelope-digest-example',
  sessionId: 'session-example',
  extractionStepId: 7,
};
let root: string;
let native: Input;
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'extraction-source-completion-')));
  const path = join(root, 'Surface.tsx');
  const caller = join(root, 'Caller.tsx');
  writeFileSync(
    path,
    `function leaf(value: string) { return value; }
export function Surface(props: { label: string; mode?: 'a' | 'b'; children?: unknown }) {
  return <section>{leaf(props.label)}{props.children}</section>;
}`,
  );
  writeFileSync(
    caller,
    `import {Surface} from './Surface'; export const Caller = () => <Surface label="sample" mode="a"/>;`,
  );
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { jsx: 'preserve' } }));
  const result = await extractReactComponents([path], undefined, { projectRoot: root, evidenceFilePaths: [caller] });
  const capture = await captureSourceEvidence({
    projectRoot: root,
    filePaths: [path],
    evidenceFilePaths: [caller],
    inventory: result.sourceInventory,
    compilerSources: result.compilerSources,
  });
  native = {
    sessionId: identity.sessionId,
    stepId: identity.extractionStepId,
    components: result.components,
    capture,
    observations: { rejected: [] },
    extractionDiagnostics: result.extractionDiagnostics,
  };
  expect(readComponentFacts(native.components[0]!.componentFacts).status).toBe('available');
  expect(readSourceReferences(native.components[0]!.componentFacts!.sourceObservations!.referenceIndex).status).toBe(
    'available',
  );
  expect(native.components[0]!.componentFacts!.sourceClosure!.nodes.length).toBeGreaterThan(0);
  expect(native.components[0]!.sourceCandidates!.length).toBeGreaterThan(0);
  expect(readSourceInventory(capture.inventory).status).toBe('available');
});
afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function digest(component: RawComponentDefinition): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        component.factSchemaVersion ?? null,
        component.sourceCandidates ?? null,
        component.sourceCandidateSources ?? [],
      ]),
    )
    .digest('hex');
}

function original(input: Input) {
  const unavailable = new Map<number, RawComponentDefinition['componentFacts']>();
  const normalized = input.components.map((component, index) => {
    const read = readComponentFacts(component.componentFacts);
    if (read.status === 'available') return { ...component, componentFacts: read.facts! };
    if (component.componentFacts === undefined) return component;
    unavailable.set(index, component.componentFacts);
    const { componentFacts: _facts, ...rest } = component;
    return rest;
  });
  const bound = bindSourceCandidatesToCapture(normalized, input.capture.files);
  const referenceIndexes = input.components.flatMap((component) => {
    const index = component.componentFacts?.sourceObservations?.referenceIndex;
    return index
      ? [
          storedReferenceIndex(
            bindSavedSourceReferences(index, input.capture.files),
            deriveComponentId(component.name, component.source),
          ).index,
        ]
      : [];
  });
  return {
    components: bound.map((component, index) =>
      unavailable.has(index) ? { ...component, componentFacts: unavailable.get(index) } : component,
    ),
    candidateDigests: Object.fromEntries(
      bound.map((component) => [deriveComponentId(component.name, component.source), digest(component)]),
    ),
    observations: {
      ...(input.observations.composition ? { composition: input.observations.composition } : {}),
      ...(referenceIndexes.length ? { referenceIndexes } : {}),
      ...(input.extractionDiagnostics?.modules.length ? { modules: input.extractionDiagnostics.modules } : {}),
    },
  };
}

function producer(files: SourceCapture['files']) {
  let active = true;
  let calls = 0;
  const paths = new Map<string, string>();
  const canonicalPath = (path: string) => {
    if (!active) throw new Error('Producer is sealed');
    calls++;
    if (!paths.has(path)) paths.set(path, canonicalSourceFactPath(path));
    return paths.get(path)!;
  };
  const hashes = new Map(files.map((file) => [canonicalPath(file.canonicalPath), file.textHash]));
  const location = createCapturedLocationBinder(files);
  const binding = {
    canonicalPath,
    captured: {
      get(path: string) {
        if (!active) throw new Error('Producer is sealed');
        calls++;
        return hashes.get(path);
      },
    },
  };
  return {
    source: {
      kind: 'producer' as const,
      inventory: native.capture.inventory,
      bindings: {
        candidate: binding,
        closure: binding,
        bindLocation: (value: Parameters<typeof location>[0]) => {
          if (!active) throw new Error('Producer is sealed');
          calls++;
          return location(value);
        },
        withinCurrent: <T>(work: () => T) => work(),
      },
    },
    seal() {
      active = false;
    },
    calls: () => calls,
  };
}

describe('detached extraction source completion', () => {
  it('exports the canonical candidate digest for native completion and saved-source validation', () => {
    expect(completion.candidateEvidenceDigest).toBeTypeOf('function');
  });

  it('computes exact candidate digest with the original minimal optional-field contract', () => {
    const component = native.components[0]!;
    expect(completion.candidateEvidenceDigest({})).toBe(
      createHash('sha256')
        .update(JSON.stringify([null, null, []]))
        .digest('hex'),
    );
    expect(
      completion.candidateEvidenceDigest({
        factSchemaVersion: component.factSchemaVersion,
        sourceCandidates: component.sourceCandidates,
        sourceCandidateSources: component.sourceCandidateSources,
      }),
    ).toBe(digest(component));
  });

  it('provides canonical preparation and final identity stamping without database ownership', () => {
    expect(completion.prepareExtractionSourceCompletion).toBeTypeOf('function');
  });

  it('matches native first mapping, ordered candidate hashes and observations', () => {
    const before = JSON.stringify(native);
    const prepared = completion.prepareExtractionSourceCompletion(native, { kind: 'capture', capture: native.capture });
    const expected = original(native);
    for (const key of ['components', 'candidateDigests', 'observations'] as const) {
      expect(JSON.stringify(prepared[key])).toBe(JSON.stringify(expected[key]));
    }
    expect(JSON.stringify(native)).toBe(before);
    expect(prepared).not.toHaveProperty('readiness');
    expect(prepared).not.toHaveProperty('captureId');
  });

  it('matches native second mapping after producer lookups are disabled', () => {
    const capability = producer(native.capture.files);
    const prepared = completion.prepareExtractionSourceCompletion(native, capability.source);
    const before = JSON.stringify(prepared);
    const calls = capability.calls();
    capability.seal();
    expect(capability.calls()).toBe(calls);
    expect(JSON.stringify(prepared.components)).toBe(JSON.stringify(original(native).components));
    expect(JSON.stringify(prepared)).toBe(before);
    expect(() => completion.prepareExtractionSourceCompletion(native, capability.source)).toThrow('Producer is sealed');
  });

  it('retains unavailable and absent sidecars by index alongside duplicate component identities', () => {
    const valid = native.components[0]!;
    const unsupported = structuredClone(valid);
    const unsupportedFacts = unsupported.componentFacts!;
    unsupportedFacts.schemaVersion = 99 as typeof unsupportedFacts.schemaVersion;
    const corrupt = structuredClone(valid);
    corrupt.componentFacts!.sourceClosure!.rootId = 'missing-root';
    const { componentFacts: _facts, ...absent } = valid;
    const input = { ...native, components: [valid, unsupported, absent, corrupt, valid] };
    const prepared = completion.prepareExtractionSourceCompletion(input, { kind: 'capture', capture: native.capture });
    const rows = prepared.components;
    expect(rows[1]!.componentFacts).toBe(unsupported.componentFacts);
    expect(rows[1]!.componentFacts).toBe(unsupported.componentFacts);
    expect(rows[2]).not.toHaveProperty('componentFacts');
    expect(rows[3]!.componentFacts).toBe(corrupt.componentFacts);
    expect(JSON.stringify(rows)).toBe(JSON.stringify(original(input).components));
    expect(JSON.stringify(prepared.observations)).toBe(JSON.stringify(original(input).observations));
    expect(Object.keys(prepared.candidateDigests)).toHaveLength(1);
  });

  it('preserves absent/null candidate fields and duplicate-last digest values with first insertion order', () => {
    const valid = native.components[0]!;
    const { sourceCandidates: _candidates, sourceCandidateSources: _sources, ...absent } = valid;
    const components = [valid, { ...valid, name: 'Second' }, { ...absent, factSchemaVersion: 3 }];
    const input = { ...native, components };
    const prepared = completion.prepareExtractionSourceCompletion(input, { kind: 'capture', capture: native.capture });
    expect(JSON.stringify(prepared.candidateDigests)).toBe(JSON.stringify(original(input).candidateDigests));
    expect(Object.keys(prepared.candidateDigests)).toEqual(
      components.slice(0, 2).map((component) => deriveComponentId(component.name, component.source)),
    );
    expect(prepared.candidateDigests[deriveComponentId(valid.name, valid.source)]).toBe(digest(components[2]!));
  });

  it.each(['unsupported', 'corrupt', 'declaration-mismatch'] as const)(
    'rejects %s reference indexes before completion preparation',
    (kind) => {
      const input = structuredClone(native);
      const index = input.components[0]!.componentFacts!.sourceObservations!.referenceIndex!;
      if (kind === 'unsupported') index.schemaVersion = 99 as typeof index.schemaVersion;
      if (kind === 'corrupt') index.used.nodes = -1;
      if (kind === 'declaration-mismatch')
        input.components[0]!.componentFacts!.sourceObservations!.componentDeclarationId = 'foreign-declaration';
      expect(() =>
        completion.prepareExtractionSourceCompletion(input, { kind: 'capture', capture: input.capture }),
      ).toThrow('Invalid completed source reference index');
    },
  );

  it.each(['unsupported', 'corrupt'] as const)('rejects %s inventory in native and producer modes', (kind) => {
    const capture = structuredClone(native.capture);
    const inventory = capture.inventory!;
    if (kind === 'unsupported') inventory.schemaVersion = 99 as typeof inventory.schemaVersion;
    else capture.inventory!.bounds.used.files = -1;
    expect(() => completion.prepareExtractionSourceCompletion(native, { kind: 'capture', capture })).toThrow(
      'Invalid completed source inventory',
    );
    const capability = producer(capture.files);
    capability.source.inventory = capture.inventory;
    expect(() => completion.prepareExtractionSourceCompletion(native, capability.source)).toThrow(
      'Invalid completed source inventory',
    );
  });

  it.each(['changed', 'null', 'excerpts', 'unavailable', 'missing', 'duplicate', 'range', 'alias'] as const)(
    'delegates %s capture/reference outcomes to the existing canonical policy',
    (kind) => {
      const input = structuredClone(native);
      const path = input.components[0]!.sourcePath!;
      const file = input.capture.files.find((item) => item.canonicalPath === path)!;
      if (kind === 'changed') file.textHash = 'changed-hash';
      if (kind === 'null') file.textHash = null;
      if (kind === 'excerpts') file.captured = { kind: 'excerpts', ranges: [] };
      if (kind === 'unavailable') file.captured = { kind: 'unavailable', reason: 'fixture-unavailable' };
      if (kind === 'missing') input.capture.files = input.capture.files.filter((item) => item !== file);
      if (kind === 'duplicate')
        input.capture.files.push({ ...file, fileId: 'duplicate-file', textHash: 'changed-hash' });
      if (kind === 'range') {
        const observations = input.components[0]!.componentFacts!.sourceObservations!;
        observations.referenceIndex = mapReferenceIndexLocations(observations.referenceIndex!, (location) => ({
          ...location,
          startLine: 9999,
          endLine: 9999,
        }));
      }
      if (kind === 'alias') {
        const alias = join(root, 'Alias.tsx');
        symlinkSync(path, alias);
        file.canonicalPath = alias;
      }
      const prepared = completion.prepareExtractionSourceCompletion(input, { kind: 'capture', capture: input.capture });
      const expected = original(input);
      expect(JSON.stringify(prepared.components)).toBe(JSON.stringify(expected.components));
      expect(JSON.stringify(prepared.candidateDigests)).toBe(JSON.stringify(expected.candidateDigests));
      expect(JSON.stringify(prepared.observations)).toBe(JSON.stringify(expected.observations));
      if (kind === 'duplicate') {
        expect(prepared.components[0]!.sourceCandidates![0]!.facts!.declarations[0]!.binding).toBe('changed');
      }
      if (['changed', 'null', 'excerpts', 'unavailable', 'missing', 'range', 'alias'].includes(kind)) {
        const referenceRead = readStoredSourceReferences(
          expandStoredReferenceIndex(prepared.observations.referenceIndexes![0] as StoredSourceReferenceIndex),
        );
        expect(referenceRead.status).toBe('available');
        if (referenceRead.status !== 'available') throw new Error('Prepared reference index is unavailable');
        expect(
          prepared.capturedSignals
            .filter((status) => status.category === 'omission')
            .map(({ path, reason }) => [path, reason]),
        ).toEqual(
          expect.arrayContaining([
            [['referenceIndexes', 0], 'coverage-partial'],
            [['referenceIndexes', 0], 'saved-reference-binding-unavailable'],
          ]),
        );
      }
    },
  );

  it('uses producer candidate and closure policies independently', () => {
    const captured = new Map(native.capture.files.map((file) => [file.canonicalPath, file.textHash]));
    const candidate = { canonicalPath: canonicalSourceFactPath, captured };
    const closure = {
      canonicalPath: canonicalSourceFactPath,
      captured: new Map([...captured].map(([path]) => [path, null])),
    };
    const source = {
      kind: 'producer' as const,
      bindings: {
        candidate,
        closure,
        bindLocation: createCapturedLocationBinder(native.capture.files),
        withinCurrent: <T>(work: () => T) => work(),
      },
    };
    const prepared = completion.prepareExtractionSourceCompletion(native, source);
    const normalized = native.components.map((component) => ({
      ...component,
      componentFacts: readComponentFacts(component.componentFacts).facts!,
    }));
    const expected = bindSourceCandidatesWithBindings(normalized, source.bindings);
    expect(JSON.stringify(prepared.components)).toBe(JSON.stringify(expected));
    expect(prepared.components[0]!.componentFacts!.sourceClosure!.binding).toBe('unverified');
  });

  it('retains prebound proof after alias mutation while legacy second mapping still observes live aliases', () => {
    const input = structuredClone(native);
    const path = input.components[0]!.sourcePath!;
    const file = input.capture.files.find((item) => item.canonicalPath === path)!;
    const alias = join(root, 'MutableAlias.tsx');
    const replacement = join(root, 'Replacement.tsx');
    writeFileSync(replacement, 'export const Replacement = () => null;');
    symlinkSync(path, alias);
    file.canonicalPath = alias;
    const prepared = completion.prepareExtractionSourceCompletion(input, { kind: 'capture', capture: input.capture });
    const stableRows = original(input).components;
    unlinkSync(alias);
    symlinkSync(replacement, alias);
    expect(JSON.stringify(prepared.components)).toBe(JSON.stringify(stableRows));
    expect(JSON.stringify(original(input).components)).not.toBe(JSON.stringify(stableRows));
  });

  it('matches the published source store and SQL sidecars', () => {
    const db = openPipelineDb(join(root, 'parity.db'));
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      const stepId = createStep(db, sessionId, 'analyze extract', {});
      const input = { ...native, sessionId, stepId };
      const prepared = completion.prepareExtractionSourceCompletion(input, { kind: 'capture', capture: input.capture });
      const handle = publishCapturedExtraction(db, input, { storageDirectory: root });
      const saved = readSavedSource(db, sessionId, handle, { storageDirectory: root });
      expect(JSON.stringify(prepared.candidateDigests)).toBe(JSON.stringify(saved.candidateDigests));
      expect(JSON.stringify(prepared.observations)).toBe(JSON.stringify(saved.observations));
      expect(input.extractionDiagnostics!.modules.length).toBeGreaterThan(0);
      expect(saved.observations.modules).toEqual(input.extractionDiagnostics!.modules);
    } finally {
      db.close();
    }
  });

  it('keeps the usages of each component that shares one declaration under its own id', async () => {
    const directory = join(root, 'aliases');
    mkdirSync(directory, { recursive: true });
    const path = join(directory, 'Button.tsx');
    const caller = join(directory, 'Page.tsx');
    writeFileSync(
      path,
      'export function Button(props: { label: string }) { return <button>{props.label}</button>; }\nexport { Button as PrimaryButton };\n',
    );
    writeFileSync(caller, `import {Button} from './Button'; export const Page = () => <Button label="go"/>;`);
    writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: { jsx: 'preserve' } }));
    const result = await extractReactComponents([path], undefined, {
      projectRoot: directory,
      evidenceFilePaths: [caller],
    });
    const ids = result.components.map((component) => deriveComponentId(component.name, component.source));
    expect(result.components.map((component) => component.name).sort()).toEqual(['Button', 'PrimaryButton']);
    expect(
      new Set(
        result.components.map((component) => component.componentFacts?.sourceObservations?.componentDeclarationId),
      ).size,
    ).toBe(1);
    const capture = await captureSourceEvidence({
      projectRoot: directory,
      filePaths: [path],
      evidenceFilePaths: [caller],
      inventory: result.sourceInventory,
      compilerSources: result.compilerSources,
    });
    const db = openPipelineDb(join(directory, 'pipeline.db'));
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      const stepId = createStep(db, sessionId, 'analyze extract', {});
      const input = {
        sessionId,
        stepId,
        components: result.components,
        capture,
        observations: { rejected: [] },
        extractionDiagnostics: result.extractionDiagnostics,
      };
      const prepared = completion.prepareExtractionSourceCompletion(input, { kind: 'capture', capture });
      expect(prepared.referenceIndexes.map((index) => index.componentId)).toEqual(ids);
      const handle = publishCapturedExtraction(db, input, { storageDirectory: directory });
      const opened = openCapturedSource(db, sessionId, handle, { storageDirectory: directory });
      if (opened.readiness !== 'ready') throw new Error(opened.reason);
      try {
        const totals = ids.map((id) => opened.authority.componentUsages(id, 0, 20, { includeStories: true }).total);
        expect(totals[0]).toBeGreaterThan(0);
        expect(totals).toEqual(prepared.referenceIndexes.map((index) => index.references.length));
      } finally {
        opened.authority.close();
      }
    } finally {
      db.close();
    }
  });

  it('gives exploration only the captured diagnostics, with module outcomes left in the source store', () => {
    const directory = join(root, 'projection');
    mkdirSync(directory, { recursive: true });
    const dbPath = join(directory, 'pipeline.db');
    const db = openPipelineDb(dbPath);
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      const stepId = createStep(db, sessionId, 'analyze extract', {});
      const input = { ...native, sessionId, stepId };
      const handle = publishCapturedExtraction(db, input);
      const binding = { dbPath, sessionId, handle };
      const diagnostics = withCapturedProjectionReference(binding, (source) => structuredClone(source.diagnostics));
      expect(diagnostics).toEqual(input.capture.diagnostics);
      expect(diagnostics.map((diagnostic) => (diagnostic as { kind?: string }).kind)).not.toContain('compiler-run');
      const evidence = join(directory, 'evidence');
      mkdirSync(evidence);
      withCapturedProjectionReference(binding, (source) =>
        writeIndexedEvidence({ directory: evidence, input: { sourceInput: source }, savedSource: binding }),
      );
      const records = readFileSync(join(evidence, 'records.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { entries: Record<string, unknown> });
      expect(records.some((record) => record.entries.kind === 'compiler-run')).toBe(false);
      const opened = openCapturedSource(db, sessionId, handle);
      if (opened.readiness !== 'ready') throw new Error(opened.reason);
      try {
        const captured = opened.authority.codec.field(opened.authority.capture, 'diagnostics');
        expect(
          records.filter((record) => 'diagnostics' in record.entries).map((record) => record.entries.diagnostics),
        ).toEqual([captured]);
      } finally {
        opened.authority.close();
      }
    } finally {
      db.close();
    }
  });
});
