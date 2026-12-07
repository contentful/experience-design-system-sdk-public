import type { IndexedEvidenceReader } from './read.js';
import type {
  EvidenceReadBatch,
  EvidenceReadBatchResult,
  EvidenceReadOperation,
  EvidenceReadResponse,
} from './types.js';

export const MAX_EVIDENCE_BATCH_OPERATIONS = 100;

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected request object');
  return value as Record<string, unknown>;
}

function fields(value: Record<string, unknown>, allowed: readonly string[]): void {
  const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
  if (unexpected !== undefined) throw new Error(`Unexpected request field: ${unexpected}`);
}

export function evidenceInteger(value: unknown, fallback?: number): number {
  const parsed = value === undefined ? fallback : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 0)
    throw new Error('Expected nonnegative integer');
  return parsed;
}

export function validateEvidenceReadOperation(value: unknown): EvidenceReadOperation {
  const request = object(value);
  const { op, pointer } = request;
  if (typeof pointer !== 'string') throw new Error('Expected evidence pointer string');
  switch (op) {
    case 'component':
    case 'exact':
      fields(request, ['op', 'pointer']);
      return { op, pointer };
    case 'read':
      fields(request, ['op', 'pointer', 'depth']);
      return { op, pointer, depth: evidenceInteger(request.depth, 1) };
    case 'list':
    case 'catalog':
    case 'inputs': {
      fields(request, ['op', 'pointer', 'offset', 'limit']);
      const offset = evidenceInteger(request.offset, 0);
      const limit = evidenceInteger(request.limit, 20);
      if (!limit) throw new Error('Page size must be positive');
      return { op, pointer, offset, limit };
    }
    case 'source': {
      fields(request, ['op', 'pointer', 'start', 'end', 'offset']);
      const start = evidenceInteger(request.start);
      const end = evidenceInteger(request.end);
      if (!start || end < start) throw new Error('Expected an inclusive positive source line range');
      return {
        op,
        pointer,
        start,
        end,
        ...(request.offset === undefined ? {} : { offset: evidenceInteger(request.offset) }),
      };
    }
    case 'candidates':
      fields(request, ['op', 'pointer', 'name']);
      if (typeof request.name !== 'string' || !request.name) throw new Error('Expected exact source input name');
      return { op, pointer, name: request.name };
    default:
      throw new Error('Expected component, read, exact, list, catalog, inputs, source or candidates');
  }
}

export function validateEvidenceReadBatch(value: unknown): EvidenceReadBatch {
  const request = object(value);
  fields(request, ['operations']);
  if (!Array.isArray(request.operations)) throw new Error('Expected operations array');
  if (request.operations.length > MAX_EVIDENCE_BATCH_OPERATIONS)
    throw new Error(`Expected at most ${MAX_EVIDENCE_BATCH_OPERATIONS} batch operations`);
  const ids = new Set<string>();
  return {
    operations: Array.from(request.operations, (value: unknown) => {
      const { id, ...operation } = object(value);
      if (typeof id !== 'string' || !id) throw new Error('Expected nonempty request ID');
      if (ids.has(id)) throw new Error(`Duplicate request ID: ${id}`);
      ids.add(id);
      return { id, ...validateEvidenceReadOperation(operation) };
    }),
  };
}

export function dispatchEvidenceReadOperation(reader: IndexedEvidenceReader, value: unknown): unknown {
  const request = validateEvidenceReadOperation(value);
  switch (request.op) {
    case 'component':
      return reader.component(request.pointer);
    case 'read':
      return reader.read(request.pointer, request.depth);
    case 'exact':
      return reader.exact(request.pointer);
    case 'catalog':
      return reader.catalog(request.pointer, request.offset, request.limit);
    case 'list':
      return reader.list(request.pointer, request.offset, request.limit);
    case 'inputs':
      return reader.inputs(request.pointer, request.offset, request.limit);
    case 'source':
      return reader.source(request.pointer, request.start, request.end, request.offset);
    case 'candidates':
      return reader.candidates(request.pointer, request.name);
  }
}

export function dispatchEvidenceReadBatch(reader: IndexedEvidenceReader, value: unknown): EvidenceReadBatchResult {
  const batch = validateEvidenceReadBatch(value);
  return {
    results: batch.operations.map(({ id, ...operation }): EvidenceReadResponse => {
      try {
        return { id, op: operation.op, ok: true, result: dispatchEvidenceReadOperation(reader, operation) };
      } catch (error) {
        return {
          id,
          op: operation.op,
          ok: false,
          error: { code: 'EVIDENCE_READ_FAILED', message: error instanceof Error ? error.message : String(error) },
        };
      }
    }),
  };
}
