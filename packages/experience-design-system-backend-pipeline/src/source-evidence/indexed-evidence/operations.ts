import { STDIN_COMMAND_RULES, stdinCommand } from '../../helpers/stdin-command.js';
import type { IndexedEvidenceReader } from './read.js';
import type {
  EvidenceReadBatch,
  EvidenceReadBatchResult,
  EvidenceReadOperation,
  EvidenceReadResponse,
  ReadOperationName,
} from './types.js';

export const MAX_EVIDENCE_BATCH_OPERATIONS = 100;

type ReadParameter =
  | { type: 'integer'; default?: number; optional?: true }
  | { type: 'string'; nonEmpty: string; optional?: true }
  | { type: 'boolean'; default: boolean }
  | { type: 'choice'; values: readonly string[]; default: string };
export interface ReadOperationSpec<C, R extends { op: string }> {
  params: Partial<Record<Exclude<keyof R, 'op'>, ReadParameter>>;
  argv: ReadonlyArray<Exclude<keyof R, 'op'>>;
  restLines?: true;
  check?: (request: R) => void;
  doc: string;
  run: (context: C, request: R) => unknown;
}
export type ReadOperationSpecs<C, O extends { op: string }> = {
  [K in O['op']]: ReadOperationSpec<C, Extract<O, { op: K }>>;
};

const pointer = { type: 'string', nonEmpty: '' } as const;
export const page = { offset: { type: 'integer', default: 0 }, limit: { type: 'integer', default: 20 } } as const;
export const positivePage = (request: { limit?: number }): void => {
  if (!request.limit) throw new Error('Page size must be positive');
};

export const sourceInputName = { type: 'string', nonEmpty: 'Expected exact source input name' } as const;
export const includeStories = { type: 'boolean', default: false } as const;
export const storyPage = (request: { includeStories?: boolean; limit?: number }): void => {
  if (request.includeStories !== true) throw new Error('Story evidence requires includeStories true');
  positivePage(request);
};

export const EVIDENCE_OPERATIONS: ReadOperationSpecs<IndexedEvidenceReader, EvidenceReadOperation> = {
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
    params: { pointer, includeStories, ...page },
    argv: ['pointer', 'offset', 'limit'],
    check: positivePage,
    doc: 'page captured usage locations of one component; usages in story files are left out; request them with --include-stories true (includeStories: true in a batch). Each entry has an evidenceOrdinal for read_location.',
    run: (reader, request) =>
      reader.componentUsages(request.pointer, request.includeStories!, request.offset, request.limit),
  },
  component_stories: {
    params: { pointer, includeStories, ...page },
    argv: ['pointer', 'includeStories', 'offset', 'limit'],
    check: storyPage,
    doc: 'page story declarations and story usages of one component; requires includeStories true.',
    run: (reader, request) => reader.componentStories(request.pointer, request.offset, request.limit),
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

function parameter(spec: ReadParameter, value: unknown): unknown {
  if (spec.type === 'integer')
    return spec.optional && value === undefined ? undefined : evidenceInteger(value, spec.default);
  if (spec.type === 'boolean') {
    if (value === undefined) return spec.default;
    if (typeof value !== 'boolean') throw new Error('Expected boolean');
    return value;
  }
  if (spec.type === 'choice') {
    if (value === undefined) return spec.default;
    if (typeof value !== 'string' || !spec.values.includes(value))
      throw new Error(`Expected ${spec.values.join(', ')}`);
    return value;
  }
  if (spec.optional && value === undefined) return undefined;
  if (typeof value !== 'string' || (spec.nonEmpty && !value)) throw new Error(spec.nonEmpty || 'Expected string');
  return value;
}

const flagName = (key: string): string => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

export interface ReadOperationRegistry<C, O extends { op: string }> {
  readonly names: ReadonlyArray<O['op']>;
  validate(value: unknown): O;
  parseArguments(operation: string | undefined, values: readonly string[]): unknown;
  docs(): string[];
  usage(command: string): string[];
  validateBatch(value: unknown): { operations: Array<O & { id: string }> };
  dispatch(context: C, value: unknown): unknown;
  dispatchBatch(context: C, value: unknown): EvidenceReadBatchResult;
}

export function readOperationRegistry<C, O extends { op: ReadOperationName }>(
  specs: ReadOperationSpecs<C, O>,
  { unknownOperationNeedsPointer, several }: { unknownOperationNeedsPointer: boolean; several: string },
): ReadOperationRegistry<C, O> {
  type Spec = ReadOperationSpec<C, O>;
  const names = Object.keys(specs) as Array<O['op']>;
  const specFor = (op: unknown): Spec | undefined =>
    typeof op === 'string' && Object.hasOwn(specs, op) ? (specs[op as O['op']] as unknown as Spec) : undefined;
  const paramsOf = (spec: Spec) => spec.params as Record<string, ReadParameter>;

  function validate(value: unknown): O {
    const request = object(value);
    const spec = specFor(request.op);
    if (
      ((!spec && unknownOperationNeedsPointer) || (spec && 'pointer' in spec.params)) &&
      typeof request.pointer !== 'string'
    )
      throw new Error('Expected evidence pointer string');
    if (!spec) throw new Error(`Expected ${names.slice(0, -1).join(', ')} or ${names.at(-1)}`);
    const unexpected = Object.keys(request).find((key) => key !== 'op' && !Object.hasOwn(spec.params, key));
    if (unexpected !== undefined) throw new Error(`Unexpected request field: ${unexpected}`);
    const operation: Record<string, unknown> = { op: request.op };
    for (const [key, param] of Object.entries(paramsOf(spec))) {
      const parsed = parameter(param, request[key]);
      if (parsed !== undefined) operation[key] = parsed;
    }
    spec.check?.(operation as O);
    return operation as O;
  }

  function parseArguments(operation: string | undefined, values: readonly string[]): unknown {
    const spec = specFor(operation);
    const request: Record<string, unknown> = { op: operation };
    if ((!spec && unknownOperationNeedsPointer) || (spec && 'pointer' in spec.params)) request.pointer = '';
    const params = spec ? paramsOf(spec) : {};
    const typed = (type: ReadParameter['type'], value: string): unknown =>
      type === 'integer'
        ? Number(value)
        : type === 'boolean' && /^(true|false)$/.test(value)
          ? value === 'true'
          : value;
    const positional: string[] = [];
    for (let index = 0; index < values.length; index++) {
      const value = values[index]!;
      if (!spec || !value.startsWith('--')) {
        positional.push(value);
        continue;
      }
      const name = value.slice(2);
      const choice = Object.entries(params).find(([, param]) => param.type === 'choice' && param.values.includes(name));
      if (choice) {
        request[choice[0]] = name;
        continue;
      }
      const key = Object.keys(params).find((candidate) => flagName(candidate) === name);
      if (key === undefined) throw new Error(`Unknown option: ${value}`);
      const next = values[++index];
      if (next === undefined) throw new Error(`Missing value for ${value}`);
      request[key] = typed(params[key]!.type, next);
    }
    if (spec?.restLines && positional.length > spec.argv.length)
      positional.splice(spec.argv.length - 1, Infinity, positional.slice(spec.argv.length - 1).join('\n'));
    if (positional.length > (spec ? spec.argv.length : 3)) throw new Error(`Unexpected trailing arguments; ${several}`);
    spec?.argv.forEach((key, index) => {
      const value = positional[index];
      if (value === undefined) return;
      request[key as string] = typed(params[key as string]!.type, value);
    });
    return request;
  }

  function docs(): string[] {
    return names.map((name) => {
      const spec = specFor(name)!;
      const options = Object.entries(paramsOf(spec))
        .filter(([key]) => !spec.argv.includes(key as never))
        .map(([key, param]) =>
          param.type === 'choice'
            ? `[${param.values.map((value) => `--${value}`).join('|')}]`
            : `[--${flagName(key)} ${key.replace(/[A-Z]/g, '_$&').toUpperCase()}]`,
        );
      return (
        [
          name,
          ...spec.argv.map((key) => String(key).replace(/[A-Z]/g, '_$&').toUpperCase()),
          ...(spec.restLines ? ['...'] : []),
          ...options,
        ].join(' ') + `: ${spec.doc}`
      );
    });
  }

  function validateBatch(value: unknown): { operations: Array<O & { id: string }> } {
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
        return { id, ...validate(operation) };
      }),
    };
  }

  function dispatch(context: C, value: unknown): unknown {
    const request = validate(value);
    return specFor(request.op)!.run(context, request);
  }

  return {
    names,
    validate,
    parseArguments,
    docs,
    usage: (command) => docs().map((line) => `${command} ${line}`),
    validateBatch,
    dispatch,
    dispatchBatch: (context, value) => ({
      results: validateBatch(value).operations.map(({ id, ...operation }): EvidenceReadResponse => {
        try {
          return { id, op: operation.op, ok: true, result: dispatch(context, operation) };
        } catch (error) {
          return {
            id,
            op: operation.op,
            ok: false,
            error: { code: 'EVIDENCE_READ_FAILED', message: error instanceof Error ? error.message : String(error) },
          };
        }
      }),
    }),
  };
}

const EVIDENCE_REGISTRY = readOperationRegistry(EVIDENCE_OPERATIONS, {
  unknownOperationNeedsPointer: true,
  several: 'use one operation or explicit batch',
});

export const validateEvidenceReadOperation = (value: unknown): EvidenceReadOperation =>
  EVIDENCE_REGISTRY.validate(value);
export const parseEvidenceReadArguments = (operation: string | undefined, values: readonly string[]): unknown =>
  EVIDENCE_REGISTRY.parseArguments(operation, values);
export const evidenceOperationDocs = (): string[] => EVIDENCE_REGISTRY.docs();
export const evidenceReaderUsage = (command: string): string[] => [
  ...EVIDENCE_REGISTRY.usage(command),
  `batch: one JSON envelope {"operations":[{"id":"...","op":"...",...}]} on stdin with at most ${MAX_EVIDENCE_BATCH_OPERATIONS} operations and unique nonempty IDs:`,
  stdinCommand(`${command} batch`),
  STDIN_COMMAND_RULES,
];
export const validateEvidenceReadBatch = (value: unknown): EvidenceReadBatch => EVIDENCE_REGISTRY.validateBatch(value);
export const dispatchEvidenceReadOperation = (reader: IndexedEvidenceReader, value: unknown): unknown =>
  EVIDENCE_REGISTRY.dispatch(reader, value);
export const dispatchEvidenceReadBatch = (reader: IndexedEvidenceReader, value: unknown): EvidenceReadBatchResult =>
  EVIDENCE_REGISTRY.dispatchBatch(reader, value);
