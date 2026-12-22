import { STDIN_COMMAND_RULES, stdinCommand } from '../../helpers/stdin-command.js';
import type { IndexedEvidenceReader } from './read.js';
import type {
  EvidenceReadBatch,
  EvidenceReadBatchResult,
  EvidenceReadOperation,
  EvidenceReadResponse,
} from './types.js';

export const MAX_EVIDENCE_BATCH_OPERATIONS = 100;

type EvidenceParameter =
  | { type: 'integer'; default?: number; optional?: true }
  | { type: 'string'; nonEmpty: string }
  | { type: 'boolean'; default: boolean };
type OperationOf<K extends EvidenceReadOperation['op']> = Extract<EvidenceReadOperation, { op: K }>;
interface EvidenceOperationSpec<K extends EvidenceReadOperation['op']> {
  params: Partial<Record<Exclude<keyof OperationOf<K>, 'op'>, EvidenceParameter>>;
  argv: ReadonlyArray<Exclude<keyof OperationOf<K>, 'op'>>;
  check?: (request: OperationOf<K>) => void;
  doc: string;
  run: (reader: IndexedEvidenceReader, request: OperationOf<K>) => unknown;
}

const pointer = { type: 'string', nonEmpty: '' } as const;
const page = { offset: { type: 'integer', default: 0 }, limit: { type: 'integer', default: 20 } } as const;
const positivePage = (request: { limit?: number }): void => {
  if (!request.limit) throw new Error('Page size must be positive');
};

const sourceInputName = { type: 'string', nonEmpty: 'Expected exact source input name' } as const;
const includeStories = { type: 'boolean', default: false } as const;
const storyPage = (request: { includeStories?: boolean; limit?: number }): void => {
  if (request.includeStories !== true) throw new Error('Story evidence requires includeStories true');
  positivePage(request);
};

export const EVIDENCE_OPERATIONS: { [K in EvidenceReadOperation['op']]: EvidenceOperationSpec<K> } = {
  component: {
    params: { pointer },
    argv: ['pointer'],
    doc: 'read one component identity, its captured definition text, extracted props/slots and references to detailed input evidence.',
    run: (reader, request) => reader.component(request.pointer),
  },
  read: {
    params: { pointer, depth: { type: 'integer', default: 1 } },
    argv: ['pointer', 'depth'],
    doc: 'inspect structure; default depth 1. Unexpanded records return evidenceId, kind, count and unread:true, never absence.',
    run: (reader, request) => reader.read(request.pointer, request.depth),
  },
  exact: {
    params: { pointer },
    argv: ['pointer'],
    doc: 'reconstruct the complete original value, resolving all storage references; this can allocate the complete expanded graph.',
    run: (reader, request) => reader.exact(request.pointer),
  },
  list: {
    params: { pointer, ...page },
    argv: ['pointer', 'offset', 'limit'],
    check: positivePage,
    doc: 'page an object, array or text chunks; default offset 0 and limit 20. Follow nextOffset until null.',
    run: (reader, request) => reader.list(request.pointer, request.offset, request.limit),
  },
  catalog: {
    params: { pointer, ...page },
    argv: ['pointer', 'offset', 'limit'],
    check: positivePage,
    doc: 'page complete component/file/section/omission inventories or /components/N/definitions; follow nextOffset until null.',
    run: (reader, request) => reader.catalog(request.pointer, request.offset, request.limit),
  },
  inputs: {
    params: { pointer, ...page },
    argv: ['pointer', 'offset', 'limit'],
    check: positivePage,
    doc: 'inspect exact source input names/types, requiredness, defaults, constraints, graph roots and gaps for one component.',
    run: (reader, request) => reader.inputs(request.pointer, request.offset, request.limit),
  },
  source: {
    params: {
      pointer,
      start: { type: 'integer' },
      end: { type: 'integer' },
      offset: { type: 'integer', optional: true },
    },
    argv: ['pointer', 'start', 'end'],
    check: ({ start, end }) => {
      if (!start || end < start) throw new Error('Expected an inclusive positive source line range');
    },
    doc: 'read original inclusive source lines with covered ranges and explicit gaps; continue with offset:nextOffset in a batch.',
    run: (reader, request) => reader.source(request.pointer, request.start, request.end, request.offset),
  },
  candidates: {
    params: { pointer, name: sourceInputName },
    argv: ['pointer', 'name'],
    doc: 'read the representation alternatives stored at extraction for one source input.',
    run: (reader, request) => reader.candidates(request.pointer, request.name),
  },
  component_usages: {
    params: { pointer, ...page },
    argv: ['pointer', 'offset', 'limit'],
    check: positivePage,
    doc: 'page captured usage locations of one component; each entry has an evidenceOrdinal for read_location.',
    run: (reader, request) => reader.componentUsages(request.pointer, request.offset, request.limit),
  },
  component_stories: {
    params: { pointer, includeStories, ...page },
    argv: ['pointer', 'includeStories', 'offset', 'limit'],
    check: storyPage,
    doc: 'page story declarations and story usages of one component; requires includeStories true.',
    run: (reader, request) => reader.componentStories(request.pointer, request.offset, request.limit),
  },
  component_files: {
    params: { pointer, ...page },
    argv: ['pointer', 'offset', 'limit'],
    check: positivePage,
    doc: 'page captured files that reference one component.',
    run: (reader, request) => reader.componentFiles(request.pointer, request.offset, request.limit),
  },
  read_location: {
    params: { ordinal: { type: 'integer' } },
    argv: ['ordinal'],
    doc: 'resolve one evidenceOrdinal to path, lines and a bounded source snippet.',
    run: (reader, request) => reader.readLocation(request.ordinal),
  },
  prop_evidence: {
    params: { pointer, name: sourceInputName, includeStories, ...page },
    argv: ['pointer', 'name', 'includeStories', 'offset', 'limit'],
    check: storyPage,
    doc: 'page story args and story usage values for one input of one component; requires includeStories true.',
    run: (reader, request) => reader.propEvidence(request.pointer, request.name, request.offset, request.limit),
  },
  find_symbol: {
    params: { name: { type: 'string', nonEmpty: 'Expected symbol name' }, ...page },
    argv: ['name', 'offset', 'limit'],
    check: positivePage,
    doc: 'page components declared or referenced under one exact name, with their role and captured file.',
    run: (reader, request) => reader.findSymbol(request.name, request.offset, request.limit),
  },
};

const OPERATION_NAMES = Object.keys(EVIDENCE_OPERATIONS) as Array<EvidenceReadOperation['op']>;
const specFor = (op: unknown) =>
  typeof op === 'string' && Object.hasOwn(EVIDENCE_OPERATIONS, op)
    ? (EVIDENCE_OPERATIONS[op as EvidenceReadOperation['op']] as unknown as EvidenceOperationSpec<
        EvidenceReadOperation['op']
      >)
    : undefined;

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected request object');
  return value as Record<string, unknown>;
}

export function evidenceInteger(value: unknown, fallback?: number): number {
  const parsed = value === undefined ? fallback : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 0)
    throw new Error('Expected nonnegative integer');
  return parsed;
}

function parameter(spec: EvidenceParameter, value: unknown): unknown {
  if (spec.type === 'integer')
    return spec.optional && value === undefined ? undefined : evidenceInteger(value, spec.default);
  if (spec.type === 'boolean') {
    if (value === undefined) return spec.default;
    if (typeof value !== 'boolean') throw new Error('Expected boolean');
    return value;
  }
  if (typeof value !== 'string' || (spec.nonEmpty && !value)) throw new Error(spec.nonEmpty || 'Expected string');
  return value;
}

export function validateEvidenceReadOperation(value: unknown): EvidenceReadOperation {
  const request = object(value);
  const spec = specFor(request.op);
  if ((!spec || 'pointer' in spec.params) && typeof request.pointer !== 'string')
    throw new Error('Expected evidence pointer string');
  if (!spec) throw new Error(`Expected ${OPERATION_NAMES.slice(0, -1).join(', ')} or ${OPERATION_NAMES.at(-1)}`);
  const unexpected = Object.keys(request).find((key) => key !== 'op' && !Object.hasOwn(spec.params, key));
  if (unexpected !== undefined) throw new Error(`Unexpected request field: ${unexpected}`);
  const operation: Record<string, unknown> = { op: request.op };
  for (const [key, param] of Object.entries(spec.params) as Array<[string, EvidenceParameter]>) {
    const parsed = parameter(param, request[key]);
    if (parsed !== undefined) operation[key] = parsed;
  }
  spec.check?.(operation as EvidenceReadOperation);
  return operation as EvidenceReadOperation;
}

export function parseEvidenceReadArguments(operation: string | undefined, values: readonly string[]): unknown {
  const spec = specFor(operation);
  if (values.length > (spec ? spec.argv.length : 3))
    throw new Error('Unexpected trailing arguments; use one operation or explicit batch');
  const request: Record<string, unknown> = { op: operation };
  if (!spec || 'pointer' in spec.params) request.pointer = '';
  spec?.argv.forEach((key, index) => {
    const value = values[index];
    const type = (spec.params[key] as EvidenceParameter).type;
    if (value === undefined) return;
    request[key] =
      type === 'integer'
        ? Number(value)
        : type === 'boolean' && /^(true|false)$/.test(value)
          ? value === 'true'
          : value;
  });
  return request;
}

export function evidenceOperationDocs(): string[] {
  return OPERATION_NAMES.map((name) => {
    const spec = EVIDENCE_OPERATIONS[name];
    return (
      [name, ...spec.argv.map((key) => String(key).replace(/[A-Z]/g, '_$&').toUpperCase())].join(' ') + `: ${spec.doc}`
    );
  });
}

export function evidenceReaderUsage(command: string): string[] {
  return [
    ...evidenceOperationDocs().map((line) => `${command} ${line}`),
    `batch: one JSON envelope {"operations":[{"id":"...","op":"...",...}]} on stdin with at most ${MAX_EVIDENCE_BATCH_OPERATIONS} operations and unique nonempty IDs:`,
    stdinCommand(`${command} batch`),
    STDIN_COMMAND_RULES,
  ];
}

export function validateEvidenceReadBatch(value: unknown): EvidenceReadBatch {
  const request = object(value);
  const unexpected = Object.keys(request).find((key) => key !== 'operations');
  if (unexpected !== undefined) throw new Error(`Unexpected request field: ${unexpected}`);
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
  return specFor(request.op)!.run(reader, request);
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
