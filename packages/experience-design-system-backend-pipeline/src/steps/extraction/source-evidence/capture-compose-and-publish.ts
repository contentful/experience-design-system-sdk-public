import { profileImportAsync, profileImportSync } from '../../../profiling/import-profile.js';
import type { DatabaseSync } from 'node:sqlite';
import { throwIfAborted } from '../../../helpers/abort.js';
import {
  assertPendingExtractionStep,
  writePreparedExtractionCompletion,
} from '../../../persistence/src/session/repositories/db.js';
import { prepareExtractionSourceCompletion } from '../../../persistence/src/session/repositories/extraction-source-completion.js';
import {
  beginCapturedSource,
  type CapturedSourceWriter,
} from '../../../persistence/src/session/repositories/source-evidence-store/writer.js';
import { openCapturedSource } from '../../../persistence/src/session/repositories/source-evidence-store/reader.js';
import type { CapturedSourceHandle } from '../../../persistence/src/session/repositories/source-evidence-store/types.js';
import {
  resolveCompositionFromCollectedEvidence,
  type ResolveCompositionResult,
} from '../../../orchestrators/run-extract-and-compose-session/helpers/resolve-composition.js';
import { calculateSlotCycles } from '../../../orchestrators/run-extract-and-compose-session/helpers/persist-slot-cycles.js';
import { withoutComponentFacts } from '../../../orchestrators/run-extract-and-compose-session/helpers/without-component-facts.js';
import { retryDatabaseWrite } from '../../../orchestrators/run-extract-and-compose-session/helpers/retry-database-write.js';
import type { ExtractAndComposeProgress } from '../../../orchestrators/run-extract-and-compose-session/types.js';
import type { RawComponentDefinition } from '../src/types/component.js';
import type { ExtractionDiagnostics } from '../src/candidates/types.js';
import type { CaptureSourceEvidenceRequest } from './types.js';
import { captureSourceEvidenceRecords } from './capture-records.js';
import { createRecordedExtractionBindings, type RecordedExtractionBindings } from './recorded-capture-bindings.js';
import { collectRecordedCompositionEvidence } from './recorded-composition-evidence.js';
import { profileImportWork } from '../../../profiling/work-timing.js';
import { encodeCaptureValue } from './captured-source-producer/encode-capture.js';
import { compactStoredReferenceIndex } from '../src/types/source-references.js';

export interface CaptureComposeAndPublishExtractionInput {
  sessionId: string;
  stepId: number;
  captureRequest: CaptureSourceEvidenceRequest;
  components: RawComponentDefinition[];
  scannedFiles: string[];
  extractionDiagnostics?: ExtractionDiagnostics;
}
export interface CaptureComposeAndPublishExtractionOptions {
  signal?: AbortSignal;
  onProgress?: (event: ExtractAndComposeProgress) => void;
  storageDirectory?: string;
  maximumCompilerFileBytes?: number;
}
export interface CaptureComposeAndPublishExtractionResult {
  composition: ResolveCompositionResult;
  sourceEvidenceHandle: CapturedSourceHandle;
}

export async function captureComposeAndPublishExtractionSource(
  db: DatabaseSync,
  input: CaptureComposeAndPublishExtractionInput,
  options: CaptureComposeAndPublishExtractionOptions = {},
): Promise<CaptureComposeAndPublishExtractionResult> {
  const signal =
    options.signal && input.captureRequest.signal
      ? AbortSignal.any([options.signal, input.captureRequest.signal])
      : (options.signal ?? input.captureRequest.signal);
  throwIfAborted(signal);
  assertPendingExtractionStep(db, input);
  const writer = beginCapturedSource(db, {
    sessionId: input.sessionId,
    extractionStepId: input.stepId,
    storageDirectory: options.storageDirectory,
    signal,
  });
  let bindings: RecordedExtractionBindings | undefined;
  let published = false;
  try {
    const recorded = await captureSourceEvidenceRecords(
      writer,
      { ...input.captureRequest, signal },
      { maximumCompilerFileBytes: options.maximumCompilerFileBytes },
    );
    const composition = await profileImportAsync('extraction.composition', () =>
      resolveCompositionFromCollectedEvidence(
        { components: input.components, signal, onProgress: options.onProgress },
        async () =>
          collectRecordedCompositionEvidence(writer, recorded, input.components, {
            signal,
            maximumFileBytes: options.maximumCompilerFileBytes,
            onActivity: (activity) => options.onProgress?.({ kind: 'composition', phase: 'resolving', activity }),
          }),
      ),
    );
    const cycles = profileImportSync('extraction.slot-cycles', () => calculateSlotCycles(composition.components));
    throwIfAborted(signal);
    bindings = profileImportSync('extraction.bind.open', () =>
      createRecordedExtractionBindings(recorded, {
        signal,
        storageDirectory: options.storageDirectory,
        maximumFileBytes: options.maximumCompilerFileBytes,
      }),
    );
    const { descriptor, components, extractionDiagnostics } = prepareAndFinalizeCapture(writer, recorded, {
      composition,
      extractionDiagnostics: input.extractionDiagnostics,
      bindings,
      signal,
      onProgress: options.onProgress,
      releaseBindings: () => {
        bindings?.close();
        bindings = undefined;
      },
    });
    throwIfAborted(signal);
    const sourceEvidenceHandle = await profileImportAsync('extraction.publish', () =>
      retryDatabaseWrite(
        () => {
          try {
            const handle = writer.publish(descriptor, (handle, capturedSource) =>
              writePreparedExtractionCompletion(db, {
                sessionId: input.sessionId,
                stepId: input.stepId,
                components,
                cycles,
                scannedFiles: input.scannedFiles,
                extractionDiagnostics,
                capturedSource,
                outputs: {
                  sessionId: input.sessionId,
                  sourceEnvelopeId: handle.envelopeId,
                  sourceEnvelopeDigest: handle.digest,
                  sourceExtractionStepId: String(handle.extractionStepId),
                },
              }),
            );
            published = true;
            return handle;
          } catch (error) {
            published =
              !db.isTransaction &&
              !!db
                .prepare(
                  'SELECT 1 FROM session_source_envelopes WHERE envelope_id=? AND session_id=? AND step_id=? AND digest=?',
                )
                .get(descriptor.handle.envelopeId, input.sessionId, input.stepId, descriptor.handle.digest);
            if (published) {
              const current = openCapturedSource(db, input.sessionId, descriptor.handle, {
                storageDirectory: options.storageDirectory,
              });
              if (current.readiness === 'ready') {
                const handle = { ...current.authority.handle };
                try {
                  current.authority.close();
                } catch {
                  /* Closing a checked read lease cannot undo publication. */
                }
                return handle;
              }
            }
            throw error;
          }
        },
        undefined,
        signal,
      ),
    );
    return { composition, sourceEvidenceHandle };
  } catch (error) {
    if (!published) writer.abort();
    throw error;
  } finally {
    bindings?.close();
  }
}

function prepareAndFinalizeCapture(
  writer: CapturedSourceWriter,
  recorded: Awaited<ReturnType<typeof captureSourceEvidenceRecords>>,
  input: {
    composition: ResolveCompositionResult;
    extractionDiagnostics: ExtractionDiagnostics | undefined;
    bindings: RecordedExtractionBindings;
    signal: AbortSignal | undefined;
    onProgress: CaptureComposeAndPublishExtractionOptions['onProgress'];
    releaseBindings: () => void;
  },
) {
  const { composition, signal } = input;
  const prepared = profileImportSync('extraction.prepare-completion', () =>
    prepareExtractionSourceCompletion(
      {
        components: composition.components,
        observations: {
          composition: composition.sourceComposition,
          accepted: composition.sourceCallSiteEvidence,
          rejected: composition.sourceCallSiteRejections,
          ...(composition.sourceCallSiteCoverage ? { callerCoverage: composition.sourceCallSiteCoverage } : {}),
        },
        extractionDiagnostics: input.extractionDiagnostics,
      },
      { kind: 'producer', bindings: input.bindings },
    ),
  );
  prepared.components = withoutComponentFacts(prepared.components);
  input.releaseBindings();
  throwIfAborted(signal);
  input.onProgress?.({ kind: 'source', phase: 'publishing', activity: 'Publishing captured source evidence…' });
  throwIfAborted(signal);
  const descriptor = profileImportSync('extraction.capture-finalize', () =>
    writer.finalize({
      capture: recorded.capture,
      observations: profileImportWork('extraction.finalize.encode-observations', () =>
        encodeCaptureValue(
          writer,
          prepared.referenceIndexes.length
            ? {
                ...prepared.observations,
                referenceIndexes: prepared.referenceIndexes.map(compactStoredReferenceIndex),
              }
            : prepared.observations,
          signal,
        ),
      ),
      candidateDigests: profileImportSync('extraction.finalize.encode-candidate-digests', () =>
        encodeCaptureValue(writer, prepared.candidateDigests, signal),
      ),
      extractionByteBinding: recorded.extractionByteBinding,
      referenceIndexes: prepared.referenceIndexes,
    }),
  );
  return { descriptor, components: prepared.components, extractionDiagnostics: prepared.extractionDiagnostics };
}
