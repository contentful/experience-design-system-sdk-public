import type { DatabaseSync } from 'node:sqlite';
import type { SharedSource } from '@contentful/experience-design-system-types';
import { writePreparedExtractionCompletion } from '../../src/persistence/src/session/repositories/db.js';
import { prepareExtractionSourceCompletion } from '../../src/persistence/src/session/repositories/extraction-source-completion.js';
import {
  beginCapturedSource,
  openCapturedSource,
} from '../../src/persistence/src/session/repositories/source-evidence-store/index.js';
import type { CapturedSourceHandle } from '../../src/persistence/src/session/repositories/source-evidence-store/types.js';
import { encodeCapturedSource } from '../../src/steps/extraction/source-evidence/captured-source-producer/index.js';
import type { SourceCapture } from '../../src/steps/extraction/source-evidence/types.js';
import type { ExtractionDiagnostics } from '../../src/steps/extraction/src/candidates/types.js';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';

type Observations = Parameters<typeof prepareExtractionSourceCompletion>[0]['observations'];

export interface CapturedExtraction {
  sessionId: string;
  stepId: number;
  components: RawComponentDefinition[];
  capture: SourceCapture;
  observations?: Observations;
  extractionDiagnostics?: ExtractionDiagnostics;
  scannedFiles?: string[];
}

export function publishCapturedExtraction(
  db: DatabaseSync,
  input: CapturedExtraction,
  options: { storageDirectory?: string } = {},
): CapturedSourceHandle {
  const prepared = prepareExtractionSourceCompletion(
    {
      components: input.components,
      observations: input.observations ?? { accepted: [], rejected: [] },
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
      cycles: [],
      scannedFiles: input.scannedFiles ?? [],
      extractionDiagnostics: prepared.extractionDiagnostics,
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
