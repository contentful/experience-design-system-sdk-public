import { capturedExplorationViewBinding } from '../captured-view-binding.js';
import { observeGenerationMemoryBound } from '../../memory/generation-memory-mode.js';
import { capturedProjectionAuthority, withCapturedProjectionReference } from '../with-captured-projection-reference.js';
import { createCapturedEvidenceEncoding, readCapturedFileCatalog } from './captured-source-view.js';
import { projectCapturedSourceFile } from '../managed-source-projections.js';
import { RAW_COMPONENT_OWNER_BYTES } from '../../persistence/src/session/repositories/raw-component-read-admission.js';
import { profileImportSync } from '../../profiling/import-profile.js';
import {
  buildOwnerInventoryEvidence,
  type OwnerInventoryEvidence,
} from '../../agents/prompts/helpers/owner-inventory-evidence.js';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildComponentEvidence,
  withoutStoryFacts,
  countComponentObservations,
} from '../../agents/prompts/helpers/build-component-evidence.js';
import type { RawComponentDefinition } from '../../steps/extraction/src/types/component.js';
import type { ExplorationSourceInput, SharedSource } from '@contentful/experience-design-system-types';
import { proveRuntimeInputOmissions } from '../runtime-input-omission.js';
import { sharedSourceFromExploration } from '../shared-source.js';
import { EvidenceRecordIndex, RECORD_INDEX_FILE } from './record-index.js';
import type { EvidenceManifest, IndexedEvidenceRequest, IndexedEvidenceResult } from './types.js';
import { StreamingEvidenceWriter } from './stream-write.js';
import {
  EvidencePreprocessing,
  INLINE_COMPONENT_BYTES,
  PREPROCESSING_BYTES,
  checkEvidenceTraversal,
} from './preprocessing.js';
import { PromptCatalogWriter, evidencePointer as pointer, readPromptCatalog } from './prompt-catalog.js';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const sourcePath = (request: IndexedEvidenceRequest): readonly string[] =>
  typeof request.savedSourceKey === 'string' ? [request.savedSourceKey] : (request.savedSourceKey ?? ['sourceInput']);
function sourceAt(input: Record<string, unknown>, path: readonly string[]): unknown {
  let value: unknown = input;
  for (const key of path) value = record(value) ? value[key] : undefined;
  return value;
}
function bindSource(input: Record<string, unknown>, path: readonly string[], source: unknown): Record<string, unknown> {
  if (!path.length || path.some((key) => typeof key !== 'string' || !key))
    throw new Error('Invalid captured source section path');
  const [key, ...rest] = path;
  if (rest.length && !record(input[key!])) throw new Error('Captured source section parent is missing');
  return { ...input, [key!]: rest.length ? bindSource(input[key!] as Record<string, unknown>, rest, source) : source };
}

function prepareInput(request: IndexedEvidenceRequest, preprocessing: EvidencePreprocessing): Record<string, unknown> {
  const input = { ...request.input };
  if (request.rawComponentsInline !== undefined || request.rawComponents !== undefined) {
    const parsed: unknown = request.rawComponents ?? JSON.parse(request.rawComponentsInline!);
    if (!Array.isArray(parsed)) throw new Error('Exploration components must be an array');
    const raw = parsed.map(withoutStoryFacts);
    for (const component of raw) {
      if (!record(component) || typeof component.name !== 'string' || typeof component.source !== 'string')
        throw new Error('Assigned exploration component/source identity missing');
      const componentId = component.component_id ?? component.componentId;
      if (componentId !== undefined && typeof componentId !== 'string')
        throw new Error('Assigned component identity invalid');
    }
    let omitted = 0;
    const ownerInventoryEvidence: OwnerInventoryEvidence[] = [];
    for (let i = 0; i < raw.length; i++) {
      request.signal?.throwIfAborted();
      const component = raw[i] as RawComponentDefinition & { component_id?: string; componentId?: string };
      const attributes = { component: component.name };
      profileImportSync(
        'inventory.artifacts.admit-owner',
        () => checkEvidenceTraversal(component, request.signal, RAW_COMPONENT_OWNER_BYTES),
        attributes,
      );
      const evidence = profileImportSync(
        'inventory.artifacts.project-facts',
        () => buildComponentEvidence([component], 'caller-provided'),
        attributes,
      );
      if (request.candidateFree) {
        omitted += countComponentObservations(evidence);
        const { name, source, component_id, sourcePath, framework } = component;
        preprocessing.append('components', i, { name, source, component_id, sourcePath, framework });
      } else {
        preprocessing.append('componentEvidence', i, evidence[0]);
        ownerInventoryEvidence.push(
          buildOwnerInventoryEvidence(
            component,
            evidence[0]!,
            i,
            record(input.sourceInput) ? 'sourceInput' : record(input.source) ? 'source' : 'sharedSource',
            record(input.sourceInput) && typeof input.sourceInput.envelopeDigest === 'string'
              ? input.sourceInput.envelopeDigest
              : null,
          ),
        );
      }
    }
    input.components = request.candidateFree ? preprocessing.array('components', raw.length) : raw;
    if (request.candidateFree) {
      input.omittedComponentFacts = omitted;
      const sourceKey = record(input.sourceInput) ? 'sourceInput' : 'sharedSource';
      if (record(input[sourceKey])) {
        const source = input[sourceKey];
        const observations = record(source.observations) ? source.observations : {};
        input[sourceKey] = {
          ...source,
          observations: { accepted: [], rejected: [] },
          omittedObservations:
            Number(source.omittedObservations ?? 0) +
            Number(input.omittedComponentFacts) +
            (Array.isArray(observations.accepted) ? observations.accepted.length : 0) +
            (Array.isArray(observations.rejected) ? observations.rejected.length : 0) +
            (observations.callerCoverage ? 1 : 0) +
            (record(observations.composition) && Array.isArray(observations.composition.claims)
              ? observations.composition.claims.length
              : 0) +
            (record(observations.composition) && Array.isArray(observations.composition.conflicts)
              ? observations.composition.conflicts.length
              : 0),
        };
      }
    } else {
      input.componentEvidence = preprocessing.array('componentEvidence', raw.length);
      input.ownerInventoryEvidence = ownerInventoryEvidence;
    }
  }
  if (!request.candidateFree) {
    const context = record(input.input) ? input.input : input;
    const components = context.components ?? input.components;
    const explorationSource = context.sourceInput ?? input.sourceInput;
    const sharedSource = context.sharedSource ?? input.sharedSource;
    let captured: SharedSource | undefined;
    const native = capturedProjectionAuthority(explorationSource);
    if (native) {
      const source = explorationSource as unknown as ExplorationSourceInput;
      captured = {
        files: [],
        components: source.components ?? [],
        extractionByteBinding: source.extractionByteBinding,
      } as unknown as SharedSource;
    } else if (record(explorationSource) && Array.isArray(explorationSource.files)) {
      const source = explorationSource as unknown as ExplorationSourceInput;
      for (let i = 0; i < source.files.length; i++) {
        checkEvidenceTraversal(source.files[i], request.signal, PREPROCESSING_BYTES);
        const projected = sharedSourceFromExploration({ ...source, files: [source.files[i]!] });
        preprocessing.append('captured-files', i, projected.files[0], projected.files[0]!.canonicalPath);
      }
      captured = {
        ...source,
        components: source.components ?? [],
        files: preprocessing.array('captured-files', source.files.length),
      } as unknown as SharedSource;
    } else if (record(sharedSource) && Array.isArray(sharedSource.files))
      captured = sharedSource as unknown as SharedSource;
    if (Array.isArray(components) && captured) {
      let count = 0;
      for (const component of components as Array<RawComponentDefinition & { component_id?: string }>) {
        checkEvidenceTraversal(component, request.signal, RAW_COMPONENT_OWNER_BYTES);
        const location = component.componentFacts?.sourceObservations?.fieldSemantics?.source;
        const nativeFiles: SharedSource['files'] = [];
        if (native && location) {
          let offset: number | null = 0;
          while (offset !== null && nativeFiles.length < 2) {
            const page = native.reader.pageFiles(offset, 100);
            for (const file of page.entries)
              if (file.canonicalPath === location.canonicalPath && nativeFiles.length < 2)
                nativeFiles.push(projectCapturedSourceFile(native.reader, file.fileId)!);
            offset = page.nextOffset;
          }
        }
        const proofSource = native
          ? { ...captured, files: nativeFiles }
          : record(explorationSource) && location
            ? {
                ...captured,
                files: preprocessing.matchingFiles('captured-files', location.canonicalPath) as SharedSource['files'],
              }
            : captured;
        for (const proof of proveRuntimeInputOmissions(component, proofSource, component.component_id))
          preprocessing.append('inputOmissionProofs', count++, {
            componentId: component.component_id,
            componentName: component.name,
            source: component.source,
            ...proof,
          });
      }
      input.inputOmissionProofs = preprocessing.array('inputOmissionProofs', count);
    }
  }
  return input;
}

export function writeIndexedEvidence(request: IndexedEvidenceRequest): IndexedEvidenceResult {
  request.signal?.throwIfAborted();
  if (request.savedSource && !capturedProjectionAuthority(sourceAt(request.input, sourcePath(request))))
    return withCapturedProjectionReference(request.savedSource, (sourceInput) => {
      const input = { ...request.input };
      const injected = capturedExplorationViewBinding(input.sourceInput);
      if (
        sourcePath(request)[0] !== 'sourceInput' &&
        injected?.sessionId === request.savedSource!.sessionId &&
        injected.handle.digest === request.savedSource!.handle.digest
      )
        delete input.sourceInput;
      return writeIndexedEvidence({ ...request, input: bindSource(input, sourcePath(request), sourceInput) });
    });
  if (
    request.rawComponents === undefined &&
    request.rawComponentsInline !== undefined &&
    Buffer.byteLength(request.rawComponentsInline) > INLINE_COMPONENT_BYTES &&
    !observeGenerationMemoryBound({
      bound: 'transport-bytes',
      scope: 'request',
      operation: 'indexed-evidence',
      observedBytes: Buffer.byteLength(request.rawComponentsInline),
      limitBytes: INLINE_COMPONENT_BYTES,
    })
  )
    throw new Error('Legacy inline components exceed bounded parsing; provide structured components or smaller input');
  const preprocessing = new EvidencePreprocessing(request.directory, request.signal);
  try {
    const input = profileImportSync('inventory.artifacts.derive-input', () => prepareInput(request, preprocessing), {
      componentCount: request.rawComponents?.length,
    });
    return writePreparedEvidence(request, input);
  } finally {
    preprocessing.close();
  }
}

export function writePreparedEvidence(
  request: IndexedEvidenceRequest,
  input: Record<string, unknown>,
): IndexedEvidenceResult {
  const manifest: EvidenceManifest = { version: 2, root: null, recordCount: 0 };
  const path = sourcePath(request),
    suppliedSource = sourceAt(input, path);
  const native = request.savedSource ? capturedProjectionAuthority(sourceAt(request.input, path)) : undefined;

  const recordIndex = new EvidenceRecordIndex(request.directory, 'create');
  const captured = native
    ? createCapturedEvidenceEncoding(
        native.binding,
        native.reader,
        native.compilerDiagnostics,
        request.candidateFree,
        recordIndex,
        pointer(...path),
      )
    : undefined;
  let writer: StreamingEvidenceWriter | undefined;
  let bytes = 0;
  let digest: string;
  try {
    writer = new StreamingEvidenceWriter(
      request.directory,
      recordIndex,
      request.signal,
      captured
        ? {
            encode: (value, writer) =>
              value === suppliedSource ? captured.encode(suppliedSource as Record<string, unknown>, writer) : undefined,
            accepts: captured.accepts,
            normalized: (value, path) =>
              path.join('\0') === sourcePath(request).join('\0')
                ? {
                    format: 'captured-source-task-identity-v1',
                    binding: native!.binding,
                    candidateFree: request.candidateFree ?? false,
                  }
                : value,
          }
        : undefined,
    );
    manifest.root = writer.profile('evidence.encoding', () => writer!.encode(input));
    if (captured) manifest.capturedSource = captured.reference();
    manifest.recordCount = writer.recordCount;
    bytes = writer.bytes;
    digest = writer.profile('evidence.digest', () => writer!.normalized(input));
    recordIndex.publish();
  } finally {
    try {
      writer?.close();
    } finally {
      recordIndex.close();
    }
  }
  chmodSync(join(request.directory, 'records.jsonl'), 0o400);
  chmodSync(join(request.directory, RECORD_INDEX_FILE), 0o400);

  const sourceKey = record(input.sourceInput) ? 'sourceInput' : record(input.source) ? 'source' : 'sharedSource';
  const source =
    native && record(suppliedSource) ? suppliedSource : record(input[sourceKey]) ? input[sourceKey] : undefined;
  const files = native
    ? []
    : source && Array.isArray(source.files)
      ? (source.files as Array<Record<string, unknown>>)
      : [];
  const components = Array.isArray(input.components) ? (input.components as Array<Record<string, unknown>>) : [];
  const catalog = new PromptCatalogWriter(request.directory, request.signal);
  try {
    manifest.catalog = profileImportSync('evidence.prompt-catalog', () => {
      for (const name of ['/components', '/files', '/sections', '/inputOmissions']) catalog.initialize(name);
      for (let i = 0; i < files.length; i++) catalog.file(i, files[i]!, sourceKey);
      for (let i = 0; i < components.length; i++)
        catalog.component(
          i,
          components[i]!,
          request.candidateFree,
          native
            ? readCapturedFileCatalog(native.reader, `/components/${i}/definitions`, {
                componentId: (components[i]!.component_id ??
                  components[i]!.componentId) as import('./types.js').EvidenceValue,
                source: components[i]!.source as import('./types.js').EvidenceValue,
                sourcePath: components[i]!.sourcePath as import('./types.js').EvidenceValue,
              }).total
            : undefined,
        );
      if (Array.isArray(input.ownerInventoryEvidence)) {
        catalog.initialize('/ownerInventoryEvidence');
        input.ownerInventoryEvidence.forEach((entry, ordinal) => {
          const manifest = entry as OwnerInventoryEvidence;
          catalog.add('/ownerInventoryEvidence', ordinal, {
            ...manifest.owner,
            policy: manifest.policy,
            digest: manifest.digest,
            channelCount: manifest.channels.length,
            pointer: pointer('ownerInventoryEvidence', ordinal),
          });
        });
      }
      let section = 0;
      for (const key in input)
        if (Object.hasOwn(input, key) && input[key] !== undefined)
          catalog.add('/sections', section++, {
            key,
            pointer: pointer(key),
            count: Array.isArray(input[key]) ? input[key].length : undefined,
          });
      if (Array.isArray(input.inputOmissionProofs))
        for (let i = 0; i < input.inputOmissionProofs.length; i++) {
          const proof = input.inputOmissionProofs[i] as Record<string, unknown>;
          catalog.add('/inputOmissions', i, {
            componentId: proof.componentId,
            component: proof.componentName,
            inputName: proof.inputName,
            kind: proof.kind,
            scope: proof.scope,
            delivery: proof.delivery,
            pointer: pointer('inputOmissionProofs', i),
          });
        }
      return catalog.publish();
    });
  } finally {
    catalog.close();
  }
  const page = (catalogPointer: string) =>
    catalogPointer === '/files' && native
      ? readCapturedFileCatalog(native.reader, catalogPointer, undefined, 0, 20, pointer(...path))
      : readPromptCatalog(request.directory, manifest.catalog, catalogPointer, 0, 20, request.signal, 12 * 1024);
  const sourceSummary = source
    ? {
        pointer: native ? pointer(...path) : pointer(sourceKey),
        coverage: source.coverage,
        promptCoverage: source.promptCoverage,
        omittedFiles: source.omittedFiles,
        omittedObservations: source.omittedObservations,
        extractionByteBinding: source.extractionByteBinding,
        diagnostics: native ? pointer(...path, 'diagnostics') : pointer(sourceKey, 'diagnostics'),
      }
    : { status: 'unavailable' };
  checkEvidenceTraversal(sourceSummary, request.signal, 4096);
  const index = {
    format: 'indexed-immutable-evidence-v2',
    storage: { bytes, recordCount: manifest.recordCount, catalogBytes: manifest.catalog.bytes },
    root: '',
    inputOmissions: page('/inputOmissions'),
    sections: page('/sections'),
    source: sourceSummary,
    components: page('/components'),
    ...(Array.isArray(input.ownerInventoryEvidence) ? { ownerInventoryEvidence: page('/ownerInventoryEvidence') } : {}),
    files: page('/files'),
  };
  writeFileSync(join(request.directory, 'manifest.json'), JSON.stringify(manifest), { mode: 0o400 });
  return { digest, recordCount: manifest.recordCount, bytes, index };
}
