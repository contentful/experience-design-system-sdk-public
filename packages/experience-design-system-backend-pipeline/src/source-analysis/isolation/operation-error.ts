import type { MemoryCapacityReason } from '../../memory/evidence-memory-errors.js';
import { ImportMemoryCapacityError } from '../../memory/evidence-memory-errors.js';
import { SourceIsolationError } from './errors.js';
import {
  captureFailureDiagnostic,
  validFailureDiagnostic,
  type FailureDiagnostic,
} from '../../profiling/failure-diagnostics.js';

const MAX_NAME = 256;
const MAX_MESSAGE = 32768;
const capacityReasons: Record<MemoryCapacityReason, true> = {
  'queue-full': true,
  'queue-bytes-full': true,
  'idle-pressure': true,
  'reservation-too-large': true,
  'dependency-wait': true,
  'measurement-limit': true,
};

export interface SourceOperationErrorEnvelope {
  version: 1;
  operation: string;
  name: string;
  message: string;
  code?: string;
  capacity?: { reason: MemoryCapacityReason; budgetBytes: number; observedRssBytes: number };
  diagnostic?: FailureDiagnostic;
}

export function encodeSourceOperationError(error: unknown, operation: string): SourceOperationErrorEnvelope {
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : 'Source operation failed.';
  if (name.length > MAX_NAME || message.length > MAX_MESSAGE)
    throw new SourceIsolationError({
      reason: 'result-too-large',
      operation,
      scope: 'result',
      limitBytes: MAX_MESSAGE * 2,
    });
  const candidateCode: unknown = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const code =
    typeof candidateCode === 'string' && candidateCode.length <= 128 && /^[A-Z][A-Z0-9_]*$/.test(candidateCode)
      ? candidateCode
      : undefined;
  return {
    version: 1,
    operation,
    name,
    message,
    diagnostic: captureFailureDiagnostic(error, { phase: 'source-operation', operation }),
    ...(code ? { code } : {}),
    ...(error instanceof ImportMemoryCapacityError
      ? { capacity: { reason: error.reason, budgetBytes: error.budgetBytes, observedRssBytes: error.observedRssBytes } }
      : {}),
  };
}

export function decodeSourceOperationError(value: unknown, operation: string): Error | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const envelope = value as SourceOperationErrorEnvelope;
  if (
    envelope.version !== 1 ||
    envelope.operation !== operation ||
    typeof envelope.name !== 'string' ||
    envelope.name.length > MAX_NAME ||
    typeof envelope.message !== 'string' ||
    envelope.message.length > MAX_MESSAGE ||
    (envelope.diagnostic !== undefined && !validFailureDiagnostic(envelope.diagnostic)) ||
    (envelope.code !== undefined &&
      (typeof envelope.code !== 'string' || envelope.code.length > 128 || !/^[A-Z][A-Z0-9_]*$/.test(envelope.code)))
  )
    return undefined;
  if (envelope.code === 'IMPORT_MEMORY_CAPACITY') {
    const capacity = envelope.capacity;
    if (
      !capacity ||
      !Object.hasOwn(capacityReasons, capacity.reason) ||
      !Number.isSafeInteger(capacity.budgetBytes) ||
      capacity.budgetBytes <= 0 ||
      !Number.isSafeInteger(capacity.observedRssBytes) ||
      capacity.observedRssBytes < 0
    )
      return undefined;
    return Object.assign(
      new ImportMemoryCapacityError(capacity.reason, capacity.budgetBytes, capacity.observedRssBytes, envelope.message),
      { ...(envelope.diagnostic ? { diagnostic: envelope.diagnostic } : {}) },
    );
  }
  return Object.assign(new Error(envelope.message), {
    name: envelope.name,
    ...(envelope.code ? { code: envelope.code } : {}),
    ...(envelope.diagnostic ? { diagnostic: envelope.diagnostic } : {}),
  });
}
