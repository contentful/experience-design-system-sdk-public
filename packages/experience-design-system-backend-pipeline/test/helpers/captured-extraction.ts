import type { DatabaseSync } from 'node:sqlite';
import type { SharedSource } from '@contentful/experience-design-system-types';
import { writePreparedExtractionCompletion } from '../../src/persistence/src/session/repositories/db.js';
import { prepareExtractionSourceCompletion } from '../../src/persistence/src/session/repositories/extraction-source-completion.js';
import {
  beginCapturedSource,
  openCapturedSource,
} from '../../src/persistence/src/session/repositories/source-evidence-store/index.js';
import type { CapturedSourceHandle } from '../../src/persistence/src/session/repositories/source-evidence-store/types.js';
import { recordId } from '../../src/persistence/src/session/repositories/source-evidence-store/exact-codec.js';
import { encodeCapturedSource } from '../../src/steps/extraction/source-evidence/captured-source-producer/index.js';
import type { SourceCapture } from '../../src/steps/extraction/source-evidence/types.js';
import type { ExtractionDiagnostics } from '../../src/steps/extraction/src/candidates/types.js';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';
import {
  expandStoredReferenceIndex,
  type StoredSourceReferenceIndex,
} from '../../src/steps/extraction/src/types/source-references.js';
import type { SourceCallSiteEvidence } from '../../src/steps/composition/src/helpers/edges/source-call-site-evidence.js';

type Observations = Parameters<typeof prepareExtractionSourceCompletion>[0]['observations'];

export interface CapturedExtraction {
  sessionId: string;
  stepId: number;
  components: RawComponentDefinition[];
  capture: SourceCapture;
  observations?: Observations;
  extractionDiagnostics?: ExtractionDiagnostics;
}

export function publishCapturedExtraction(
  db: DatabaseSync,
  input: CapturedExtraction,
  options: { storageDirectory?: string } = {},
): CapturedSourceHandle {
  const prepared = prepareExtractionSourceCompletion(
    {
      components: input.components,
      observations: input.observations ?? { rejected: [] },
      extractionDiagnostics: input.extractionDiagnostics,
    },
    { kind: 'capture', capture: input.capture },
  );
  const writer = beginCapturedSource(db, {
    sessionId: input.sessionId,
    extractionStepId: input.stepId,
    storageDirectory: options.storageDirectory,
  });
  const descriptor = encodeCapturedSource(writer, {
    capture: input.capture,
    observations: prepared.observations,
    candidateDigests: prepared.candidateDigests,
  });
  return writer.publish(descriptor, (handle, capturedSource) =>
    writePreparedExtractionCompletion(db, {
      sessionId: input.sessionId,
      stepId: input.stepId,
      components: prepared.components,
      sourceTypeGraphs: prepared.sourceTypeGraphs,
      representationCandidates: prepared.representationCandidates,
      propForwards: prepared.propForwards.rows,
      cycles: [],
      capturedSource,
      capturedSignals: prepared.capturedSignals,
      outputs: {
        sessionId: input.sessionId,
        sourceEnvelopeId: handle.envelopeId,
        sourceEnvelopeDigest: handle.digest,
        sourceExtractionStepId: String(handle.extractionStepId),
      },
    }),
  );
}

export interface SavedSource {
  revision: string;
  capture: SourceCapture;
  observations: NonNullable<SharedSource['observations']>;
  candidateDigests?: Record<string, string>;
}

export function readSavedSource(
  db: DatabaseSync,
  sessionId: string,
  handle?: Pick<CapturedSourceHandle, 'envelopeId' | 'digest' | 'extractionStepId'>,
  options: { storageDirectory?: string } = {},
): SavedSource {
  const opened = openCapturedSource(db, sessionId, handle, options);
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  try {
    return opened.authority.readBoundedRecord({ ref: opened.authority.handle.rootRecordId }) as SavedSource;
  } finally {
    opened.authority.close();
  }
}

export function storedSettledRenders(db: DatabaseSync, sessionId: string) {
  const rejected = new Set(
    db
      .prepare("SELECT pointer FROM component_signals WHERE session_id = ? AND category = 'rejected-call'")
      .all(sessionId)
      .map((row) => String(row.pointer)),
  );
  const opened = openCapturedSource(db, sessionId);
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  const { codec, observations } = opened.authority;
  try {
    const stored = codec.field(observations, 'referenceIndexes');
    return [...(stored ? codec.entries(stored) : [])]
      .flatMap(({ value }) => {
        const index = expandStoredReferenceIndex(codec.materialize(value) as StoredSourceReferenceIndex);
        const ids = [...codec.entries(codec.field(value, 'references')!)].map((entry) => recordId(entry.value));
        return index.references
          .filter(
            (reference, position) =>
              reference.kind === 'jsx' &&
              reference.location.binding === 'verified' &&
              reference.targets.some((target) => target.declarationId === index.componentDeclarationId) &&
              !rejected.has(ids[position]!),
          )
          .map((reference) => ({
            childDeclarationId: index.componentDeclarationId,
            childSourcePath: index.declaration.canonicalPath,
            sourcePath: reference.location.canonicalPath,
            startOffset: reference.location.startOffset,
            endOffset: reference.location.endOffset,
            startLine: reference.location.startLine,
            endLine: reference.location.endLine,
            sourceTextHash: reference.location.textHash,
            excerpt: reference.expression,
            parentDeclarationId: reference.owner
              ? `${reference.owner.canonicalPath}:${reference.owner.textHash}:${reference.owner.startOffset}:${reference.owner.endOffset}`
              : null,
          }));
      })
      .sort(renderOrder);
  } finally {
    opened.authority.close();
  }
}

export function expectedSettledRenders(renders: readonly SourceCallSiteEvidence[]) {
  return renders
    .map((render) => ({
      childDeclarationId: render.childDeclarationId,
      childSourcePath: render.childSourcePath,
      sourcePath: render.sourcePath,
      startOffset: render.startOffset,
      endOffset: render.endOffset,
      startLine: render.startLine,
      endLine: render.endLine,
      sourceTextHash: render.sourceTextHash,
      excerpt: render.excerpt,
      parentDeclarationId: render.parentDeclarationId,
    }))
    .sort(renderOrder);
}

function renderOrder(
  a: { sourcePath: string | null; startOffset?: number | null; childDeclarationId?: string },
  b: { sourcePath: string | null; startOffset?: number | null; childDeclarationId?: string },
): number {
  return (
    (a.sourcePath ?? '').localeCompare(b.sourcePath ?? '') ||
    (a.startOffset ?? 0) - (b.startOffset ?? 0) ||
    (a.childDeclarationId ?? '').localeCompare(b.childDeclarationId ?? '')
  );
}
