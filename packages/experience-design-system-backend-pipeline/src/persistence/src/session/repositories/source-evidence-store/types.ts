import type { EvidenceValue, EvidenceEncodedPage } from '../../../../../source-evidence/indexed-evidence/types.js';
import type { SourceCapture, CapturedSourceFile } from '../../../../../steps/extraction/source-evidence/types.js';
import type { SourceEvidenceHandle } from '../db.js';
import type { StoredSourceReferenceIndex } from '../../../../../steps/extraction/src/types/source-references.js';

export const SOURCE_UNIT_BYTES = 8 * 1024 * 1024;
export const SOURCE_PAGE_BYTES = 64 * 1024;
export const CAPTURED_SOURCE_REVISION = 'source-evidence-v5';
export interface CapturedSourceHandle extends SourceEvidenceHandle {
  storageVersion: 1;
  sessionId: string;
  storeId: string;
  rootRecordId: string;
}
export interface CapturedSourceDescriptor {
  format: 'captured-source-records';
  version: 1;
  handle: CapturedSourceHandle;
}
export interface CapturedFileHandle {
  ordinal: number;
  recordId: string;
  fileId: string;
  canonicalPath: string;
  displayPath: string;
  compilerContextId?: string;
  textHash: string | null;
  kind: CapturedSourceFile['captured']['kind'];
}
export interface CapturedPage<T> {
  entries: T[];
  offset: number;
  nextOffset: number | null;
  total: number;
}
export interface CapturedSourceInput {
  sessionId: string;
  extractionStepId: number;
  envelopeId?: string;
  storageDirectory?: string;
  signal?: AbortSignal;
}
export interface CapturedSourceFinalization {
  capture: EvidenceValue;
  observations: EvidenceValue;
  candidateDigests?: EvidenceValue;
  extractionByteBinding: SourceCapture['extractionByteBinding'];
  referenceIndexes?: readonly StoredSourceReferenceIndex[];
}
export type CapturedSourceSectionPage = EvidenceEncodedPage;

export interface StagedTextHandle {
  readonly storeId: string;
  readonly textId: string;
  readonly codeUnits: number;
  readonly utf8Bytes: number;
  readonly textHash: string;
  readonly startLine: number;
  readonly codeUnitOffset: number | null;
}
export interface StagedTextCoordinates {
  startLine?: number;
  codeUnitOffset?: number | null;
}
export type StagedTextPage = CapturedPage<{
  text: string;
  startLine: number;
  endLine: number;
  codeUnitOffset: number | null;
}>;
export interface StagedTextLease {
  page(offset?: number, limit?: number): StagedTextPage;
  readAll(maximumBytes: number): string;
  close(): void;
}
