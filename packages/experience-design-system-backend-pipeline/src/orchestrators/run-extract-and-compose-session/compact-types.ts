import type { SourceEvidenceHandle } from '../../persistence/src/session/repositories/db.js';
import type { RunExtractAndComposeSessionRequest, RunExtractAndComposeSessionResponse } from './types.js';
import {
  defaultTransportLimits,
  measureTransportValue,
  type TransportLimits,
} from '../../source-analysis/isolation/transport.js';
import { SourceIsolationError } from '../../source-analysis/isolation/errors.js';

export type CompactExtractAndComposeSessionRequest = Omit<
  RunExtractAndComposeSessionRequest,
  'onDebugEvent' | 'onExclusion' | 'onComponentsStored' | 'agent' | 'agentModel' | 'bedrock' | 'compositionRefresh'
>;
export type CompactExtractionInput = Omit<
  CompactExtractAndComposeSessionRequest,
  'signal' | 'onProgress' | 'onSessionCreated'
> & { dbPath: string };
export interface BoundedWarningSummary {
  totalCount: number;
  samples: string[];
  omittedCount: number;
  truncatedCount: number;
}
export interface CompactExtractAndComposeSessionResponse {
  sessionId: string;
  componentCount: number;
  scannedFileCount: number;
  compositionPhase: 'done' | 'cache-hit';
  sourceEvidenceHandle: SourceEvidenceHandle;
  warnings: { extractionAndQuality: BoundedWarningSummary; composition: BoundedWarningSummary; conflictCount: number };
}
export const compactExtractionResultLimits: TransportLimits = Object.freeze({
  ...defaultTransportLimits,
  maxBytes: 64 * 1024,
  maxGraphBytes: 256 * 1024,
  maxNodes: 256,
  maxEntries: 2048,
});
const sampleCount = 8;
const sampleCharacters = 256;
function warningSummary(warnings: readonly string[]): BoundedWarningSummary {
  const retained = warnings.slice(0, sampleCount);
  return {
    totalCount: warnings.length,
    samples: retained.map((warning) => warning.slice(0, sampleCharacters)),
    omittedCount: warnings.length - retained.length,
    truncatedCount: retained.filter((warning) => warning.length > sampleCharacters).length,
  };
}
export function compactExtractionResult(
  result: RunExtractAndComposeSessionResponse,
): CompactExtractAndComposeSessionResponse {
  const compact = {
    sessionId: result.sessionId,
    componentCount: result.components.length,
    scannedFileCount: result.scannedFileCount,
    compositionPhase: result.compositionPhase,
    sourceEvidenceHandle: result.sourceEvidenceHandle,
    warnings: {
      extractionAndQuality: warningSummary(result.warnings),
      composition: warningSummary(result.compositionWarnings),
      conflictCount: result.conflicts.length,
    },
  };
  assertCompactExtractionResult(compact);
  return compact;
}
function exactKeys(value: object, keys: string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}
function validSummary(value: BoundedWarningSummary): boolean {
  return (
    !!value &&
    exactKeys(value, ['totalCount', 'samples', 'omittedCount', 'truncatedCount']) &&
    [value.totalCount, value.omittedCount, value.truncatedCount].every(
      (count) => Number.isSafeInteger(count) && count >= 0,
    ) &&
    Array.isArray(value.samples) &&
    value.samples.length <= sampleCount &&
    value.samples.every((sample) => typeof sample === 'string' && sample.length <= sampleCharacters) &&
    value.totalCount === value.samples.length + value.omittedCount &&
    value.truncatedCount <= value.samples.length
  );
}
export function assertCompactExtractionResult(
  value: unknown,
): asserts value is CompactExtractAndComposeSessionResponse {
  measureTransportValue(value, 'extractAndComposeImport', 'result', compactExtractionResultLimits);
  const result = value as CompactExtractAndComposeSessionResponse;
  const handle = result?.sourceEvidenceHandle;
  if (
    !result ||
    !exactKeys(result, [
      'sessionId',
      'componentCount',
      'scannedFileCount',
      'compositionPhase',
      'sourceEvidenceHandle',
      'warnings',
    ]) ||
    typeof result.sessionId !== 'string' ||
    !result.sessionId.length ||
    result.sessionId.length > 256 ||
    ![result.componentCount, result.scannedFileCount, result.warnings?.conflictCount].every(
      (count) => Number.isSafeInteger(count) && count >= 0,
    ) ||
    !['done', 'cache-hit'].includes(result.compositionPhase) ||
    !handle ||
    !exactKeys(handle, ['envelopeId', 'digest', 'extractionStepId', 'coverage', 'readiness']) ||
    typeof handle.envelopeId !== 'string' ||
    !handle.envelopeId.length ||
    handle.envelopeId.length > 256 ||
    typeof handle.digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(handle.digest) ||
    !Number.isSafeInteger(handle.extractionStepId) ||
    handle.extractionStepId <= 0 ||
    handle.readiness !== 'ready' ||
    !['complete-within-declared-bound', 'partial', 'unavailable'].includes(handle.coverage) ||
    !exactKeys(result.warnings, ['extractionAndQuality', 'composition', 'conflictCount']) ||
    !validSummary(result.warnings.extractionAndQuality) ||
    !validSummary(result.warnings.composition)
  )
    throw new SourceIsolationError({
      reason: 'unsupported-value',
      operation: 'extractAndComposeImport',
      scope: 'result',
    });
}

export function assertCompactExtractionInput(value: unknown): asserts value is CompactExtractionInput {
  const input = value as CompactExtractionInput;
  const fields = [
    'dbPath',
    'projectPath',
    'outDir',
    'promptOverrides',
    'noCache',
    'discoveryHandle',
    'filePaths',
    'evidenceFilePaths',
    'sourceInventory',
    'resolveUnreachable',
  ];
  if (
    !input ||
    typeof input !== 'object' ||
    Object.keys(input).some((key) => !fields.includes(key)) ||
    ![input.dbPath, input.projectPath, input.outDir].every((path) => typeof path === 'string' && path.length > 0) ||
    typeof input.noCache !== 'boolean' ||
    !Array.isArray(input.promptOverrides) ||
    !input.promptOverrides.every((override) => typeof override === 'string') ||
    [input.filePaths, input.evidenceFilePaths].some(
      (paths) => paths !== undefined && (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string')),
    ) ||
    (input.resolveUnreachable !== undefined && !['auto', 'always', 'never'].includes(input.resolveUnreachable))
  )
    throw new Error('Invalid compact extraction request.');
}
