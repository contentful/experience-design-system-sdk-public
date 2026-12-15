import type {
  ExplorationSourceInput,
  SharedSource,
  SharedSourceFile,
} from '@contentful/experience-design-system-types';
import { types } from 'node:util';
import type { CapturedSourceReader } from '../persistence/src/session/repositories/source-evidence-store/reader.js';
import type {
  CapturedFileHandle,
  CapturedPage,
} from '../persistence/src/session/repositories/source-evidence-store/types.js';
import { SOURCE_UNIT_BYTES } from '../persistence/src/session/repositories/source-evidence-store/types.js';
import type { CapturedSourceFile, SourceCapture, SourceResolution } from '../steps/extraction/source-evidence/types.js';
import { DEFAULT_SOURCE_CAPTURE_LIMITS } from '../steps/extraction/source-evidence/types.js';
import type { EvidenceValue } from './indexed-evidence/types.js';
import { projectCapturedFile } from './shared-source.js';
import { countPreparation } from '../profiling/preparation-counters.js';
import { BoundedResidentCache } from '../memory/bounded-resident-cache.js';
import { capturedOutgoingClosure } from './captured-outgoing.js';
import { observeGenerationMemoryBound } from '../memory/generation-memory-mode.js';

export interface CapturedProjectionOptions {
  signal?: AbortSignal;
  maxEncodedBytes?: number;
  maxMetadataBytes?: number;
}

const nativeRecordReferences = new WeakMap<object, { reader: CapturedSourceReader; value: { ref: string } }>();
const nativeFileReferences = new WeakMap<object, { reader: CapturedSourceReader; file: CapturedFileHandle }>();

export function capturedProjectionRecordReference(value: unknown) {
  return value && typeof value === 'object' ? nativeRecordReferences.get(value) : undefined;
}
export function capturedProjectionFileReference(value: unknown) {
  return value && typeof value === 'object' ? nativeFileReferences.get(value) : undefined;
}

export class CapturedProjectionCapacityError extends Error {
  readonly code = 'CAPTURED_PROJECTION_CAPACITY';
  readonly recoverable = true;
  constructor(
    readonly maximumBytes: number,
    readonly budget: 'output' | 'metadata' = 'output',
  ) {
    super(`Complete captured projection exceeds its admitted ${budget} budget`);
    this.name = 'CapturedProjectionCapacityError';
  }
}

class RecordProjection {
  constructor(
    readonly value: EvidenceValue,
    readonly inventory = false,
    readonly path: string[] = [],
  ) {}
}
class ProjectionArray {
  constructor(
    readonly entries: () => Iterable<unknown>,
    readonly length?: number,
    readonly read?: (ordinal: number) => unknown,
  ) {}
}

class ProjectionOperation {
  private readonly arrayKeys = new WeakMap<ProjectionArray, string>();
  private nextArrayKey = 0;
  private readonly arrayCache = new BoundedResidentCache<unknown[]>({
    maxBytes: 2 * 1024 * 1024,
    maxEntries: 512,
    idleMs: 60000,
  });
  private readonly fileCache = new BoundedResidentCache<string>({
    maxBytes: SOURCE_UNIT_BYTES,
    maxEntries: 512,
    idleMs: 60000,
    onEvict: () => countPreparation('residentEvictions'),
  });
  readonly maximum: number;
  readonly metadataMaximum: number;
  constructor(
    readonly reader: CapturedSourceReader,
    readonly options: CapturedProjectionOptions,
  ) {
    this.maximum = options.maxEncodedBytes ?? SOURCE_UNIT_BYTES;
    this.metadataMaximum = options.maxMetadataBytes ?? SOURCE_UNIT_BYTES;
    if (!Number.isSafeInteger(this.maximum) || this.maximum < 1)
      throw new Error('Invalid captured projection output budget');
    if (
      !Number.isSafeInteger(this.metadataMaximum) ||
      this.metadataMaximum < 1 ||
      this.metadataMaximum > SOURCE_UNIT_BYTES
    )
      throw new Error('Invalid captured projection metadata budget');
    this.check();
  }
  check(): void {
    this.options.signal?.throwIfAborted();
    this.reader.assertCurrent();
  }
  capacity(bytes: number): void {
    if (
      bytes > this.maximum &&
      !observeGenerationMemoryBound({
        bound: 'transport-bytes',
        scope: 'result',
        operation: 'captured-projection-output',
        observedBytes: bytes,
        limitBytes: this.maximum,
      })
    )
      throw new CapturedProjectionCapacityError(this.maximum);
  }
  metadataCapacity(bytes: number): void {
    if (
      bytes > this.metadataMaximum &&
      !observeGenerationMemoryBound({
        bound: 'transport-bytes',
        scope: 'result',
        operation: 'captured-projection-metadata',
        observedBytes: bytes,
        limitBytes: this.metadataMaximum,
      })
    )
      throw new CapturedProjectionCapacityError(this.metadataMaximum, 'metadata');
  }
  *pages<T>(load: (offset: number) => CapturedPage<T>): Generator<T> {
    let offset: number | null = 0;
    while (offset !== null) {
      this.check();
      const page = load(offset);
      const next: number = offset + page.entries.length;
      if (
        page.offset !== offset ||
        !Number.isSafeInteger(page.total) ||
        page.total < next ||
        page.nextOffset !== (next < page.total ? next : null) ||
        (page.nextOffset !== null && page.nextOffset <= offset)
      )
        throw new Error('Incomplete captured projection page');
      for (const entry of page.entries) {
        this.check();
        yield entry;
      }
      offset = page.nextOffset;
    }
    this.check();
  }
  *entries(value: EvidenceValue) {
    yield* this.pages((offset) => this.reader.section(value, offset));
  }
  field(value: EvidenceValue, key: string): EvidenceValue | undefined {
    for (const entry of this.entries(value)) if (entry.key === key) return entry.value;
    return undefined;
  }
  required(value: EvidenceValue, key: string): EvidenceValue {
    const result = this.field(value, key);
    if (result === undefined) throw new Error(`Missing captured projection field: ${key}`);
    return result;
  }
  unit<T>(value: EvidenceValue): T {
    this.check();
    if (value === null || typeof value !== 'object') return value as T;
    let result: T;
    try {
      result = this.reader.readBoundedRecord(value, this.metadataMaximum) as T;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'Captured source unit requires unsupported full expansion')
        throw error;
      if (
        !observeGenerationMemoryBound({
          bound: 'transport-bytes',
          scope: 'result',
          operation: 'captured-projection-unit',
          estimatedBytes: this.metadataMaximum + 1,
          limitBytes: this.metadataMaximum,
        })
      )
        throw new CapturedProjectionCapacityError(this.metadataMaximum, 'metadata');
      result = this.reader.readBoundedRecord(value, Number.MAX_SAFE_INTEGER) as T;
    }
    this.check();
    return result;
  }
  scalar<T>(value: EvidenceValue, key: string): T {
    return this.unit<T>(this.required(value, key));
  }
  metadata(file: CapturedFileHandle): Pick<CapturedSourceFile, 'roles' | 'componentRefs'> {
    const root = { ref: file.recordId };
    return { roles: this.scalar(root, 'roles'), componentRefs: this.scalar(root, 'componentRefs') };
  }
  *files(): Generator<CapturedFileHandle> {
    yield* this.pages((offset) => this.reader.pageFiles(offset));
  }
  *edges(): Generator<SourceResolution> {
    for (const entry of this.entries(this.required(this.reader.capture, 'resolution')))
      yield this.unit<SourceResolution>(entry.value);
  }
  capturedFile(file: CapturedFileHandle): CapturedSourceFile {
    countPreparation('fileReads');
    this.check();
    const cacheKey = `${file.ordinal}:${file.recordId}`;
    const cached = this.fileCache.get(cacheKey);
    if (cached !== undefined) {
      countPreparation('fileCacheHits');
      return JSON.parse(cached) as CapturedSourceFile;
    }
    countPreparation('fileCacheMisses');
    const result = this.readCapturedFile(file);
    const encoded = JSON.stringify(result);
    this.fileCache.set(cacheKey, encoded, encoded.length * 2 + cacheKey.length * 2 + 256);
    return result;
  }
  private readCapturedFile(file: CapturedFileHandle): CapturedSourceFile {
    const metadata = this.metadata(file),
      root = { ref: file.recordId };
    const captured = this.required(root, 'captured');
    if (file.kind === 'unavailable')
      return { ...file, ...metadata, captured: { kind: 'unavailable', reason: this.scalar(captured, 'reason') } };
    const ranges: Array<{ startLine: number; endLine: number; text: string }> = [];
    let rangeBytes = 0;
    if (file.kind === 'excerpts')
      for (const entry of this.entries(this.required(captured, 'ranges'))) {
        const range = {
          startLine: this.scalar<number>(entry.value, 'startLine'),
          endLine: this.scalar<number>(entry.value, 'endLine'),
          text: '',
        };
        rangeBytes += Buffer.byteLength(JSON.stringify(range));
        this.metadataCapacity(rangeBytes);
        ranges.push(range);
      }
    const chunks: string[][] = file.kind === 'full' ? [[]] : ranges.map(() => []);
    let units = 0;
    for (const chunk of this.pages((offset) => this.reader.readFileChunks(file, offset))) {
      units += chunk.text.length;
      if (units > DEFAULT_SOURCE_CAPTURE_LIMITS.maxFileBytes)
        throw new Error('Captured projection file exceeds supported text unit');
      this.capacity(units);
      const target = chunks[chunk.rangeOrdinal];
      if (!target) throw new Error('Incomplete captured projection range');
      target.push(chunk.text);
    }
    this.check();
    const texts = chunks.map((parts) => parts.join(''));
    const textBytes = texts.reduce((total, text) => total + Buffer.byteLength(text), 0);
    if (textBytes > DEFAULT_SOURCE_CAPTURE_LIMITS.maxFileBytes)
      throw new Error('Captured projection file exceeds supported text unit');
    if (file.kind === 'full') return { ...file, ...metadata, captured: { kind: 'full', text: texts[0]! } };
    return {
      ...file,
      ...metadata,
      captured: { kind: 'excerpts', ranges: ranges.map((range, n) => ({ ...range, text: texts[n]! })) },
    };
  }
  view(value: unknown): unknown {
    this.check();
    if (value instanceof RecordProjection) {
      if (value.value === null || typeof value.value !== 'object') return value.value;
      const kind = this.reader.describeRecord(value.value.ref).kind;
      if (kind === 'text') return this.unit(value.value);
      const entries: Array<[string, unknown]> = [];
      let metadataBytes = 0;
      for (const entry of this.recordEntries(value)) {
        metadataBytes += Buffer.byteLength(entry[0]) + 80;
        this.metadataCapacity(metadataBytes);
        entries.push(entry);
      }
      const result =
        kind === 'array' ? this.arrayView(entries.length, (ordinal) => entries[ordinal]![1]) : this.objectView(entries);
      if (!value.inventory) {
        nativeRecordReferences.set(result, { reader: this.reader, value: value.value });
        Object.freeze(result);
      }
      return result;
    }
    if (value instanceof ProjectionArray) {
      if (value.length !== undefined && value.read) return this.arrayView(value.length, value.read);
      let key = this.arrayKeys.get(value);
      if (key === undefined) {
        key = String(this.nextArrayKey++);
        this.arrayKeys.set(value, key);
      }
      let entries = this.arrayCache.get(key);
      if (entries === undefined) {
        entries = [];
        let bytes = 0;
        for (const entry of value.entries()) {
          this.metadataCapacity((entries.length + 1) * 80);
          entries.push(entry);
          bytes += (JSON.stringify(entry)?.length ?? 0) * 2 + 128;
        }
        this.arrayCache.set(key, entries, Math.max(1, bytes));
      }
      const retained = entries;
      return this.arrayView(retained.length, (ordinal) => retained[ordinal]);
    }
    if (Array.isArray(value)) return this.arrayView(value.length, (ordinal) => value[ordinal]);
    if (value && typeof value === 'object') {
      const result = this.objectView(Object.entries(value));
      const saved = nativeFileReferences.get(value);
      if (saved) {
        nativeFileReferences.set(result, saved);
        Object.freeze(result);
      }
      return result;
    }
    return value;
  }
  private objectView(entries: Iterable<[string, unknown]>): object {
    const result = {};
    for (const [key, value] of entries)
      Object.defineProperty(result, key, {
        enumerable: true,
        configurable: true,
        get: () => this.view(value),
      });
    return result;
  }
  private arrayView(length: number, read: (ordinal: number) => unknown): unknown[] {
    this.metadataCapacity(length * 80);
    const result: unknown[] = [];
    for (let ordinal = 0; ordinal < length; ordinal++)
      Object.defineProperty(result, ordinal, {
        enumerable: true,
        configurable: true,
        get: () => this.view(read(ordinal)),
      });
    return result;
  }
  finish<T>(value: unknown, pretty = false, decode = true): T {
    let admitted = 0;
    for (const fragment of this.json(value, pretty)) {
      admitted += Buffer.byteLength(fragment);
      this.capacity(admitted);
    }
    this.check();
    let output = '',
      retained = 0;
    for (const fragment of this.json(value, pretty)) {
      retained += Buffer.byteLength(fragment);
      this.capacity(retained);
      output += fragment;
    }
    this.check();
    if (retained !== admitted) throw new Error('Changed captured projection during admission');
    const result = (decode ? JSON.parse(output) : output) as T;
    this.check();
    return result;
  }
  private *json(value: unknown, pretty: boolean, depth = 0): Generator<string> {
    this.check();
    if (depth > 128) throw new Error('Captured projection exceeds supported nesting depth');
    if (types.isBooleanObject(value)) {
      yield JSON.stringify(Boolean.prototype.valueOf.call(value));
      return;
    }
    if (types.isNumberObject(value)) {
      yield JSON.stringify(Number.prototype.valueOf.call(value));
      return;
    }
    if (types.isStringObject(value)) {
      yield* this.stringJson(String.prototype.valueOf.call(value));
      return;
    }
    if (value instanceof RecordProjection && (value.value === null || typeof value.value !== 'object')) {
      if (typeof value.value === 'string') {
        yield* this.stringJson(value.value);
        return;
      }
      yield JSON.stringify(value.value);
      return;
    }
    if (
      value instanceof RecordProjection &&
      typeof value.value === 'object' &&
      value.value !== null &&
      this.reader.describeRecord(value.value.ref).kind === 'text'
    ) {
      yield '"';
      let pending = '';
      for (const entry of this.entries(value.value)) {
        const text = pending + String(entry.value),
          last = text.charCodeAt(text.length - 1);
        pending = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : '';
        yield JSON.stringify(pending ? text.slice(0, -1) : text).slice(1, -1);
      }
      if (pending) yield JSON.stringify(pending).slice(1, -1);
      yield '"';
      return;
    }
    const backed = value instanceof RecordProjection;
    const array =
      value instanceof ProjectionArray ||
      Array.isArray(value) ||
      (backed && this.reader.describeRecord((value.value as { ref: string }).ref).kind === 'array');
    if (!array && !backed && (value === null || typeof value !== 'object' || value instanceof Date)) {
      if (typeof value === 'string') {
        yield* this.stringJson(value);
        return;
      }
      yield JSON.stringify(value) ?? 'null';
      return;
    }
    const entries: Iterable<[string, unknown]> = backed
      ? this.recordEntries(value)
      : value instanceof ProjectionArray
        ? (function* () {
            let n = 0;
            for (const item of value.entries()) yield [String(n++), item] as [string, unknown];
          })()
        : Array.isArray(value)
          ? (function* () {
              for (const [key, item] of value.entries()) yield [String(key), item] as [string, unknown];
            })()
          : Object.entries(value as object).filter(([, item]) => item !== undefined);
    yield array ? '[' : '{';
    let count = 0;
    for (const [key, item] of entries) {
      this.check();
      if (count++) yield ',';
      if (pretty) yield '\n' + '  '.repeat(depth + 1);
      if (!array) {
        yield* this.stringJson(key);
        yield pretty ? ': ' : ':';
      }
      yield* this.json(item, pretty, depth + 1);
    }
    if (count && pretty) yield '\n' + '  '.repeat(depth);
    yield array ? ']' : '}';
  }
  private *stringJson(text: string): Generator<string> {
    yield '"';
    for (let start = 0; start < text.length; ) {
      this.check();
      let end = Math.min(start + 8192, text.length);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      yield JSON.stringify(text.slice(start, end)).slice(1, -1);
      start = end;
    }
    yield '"';
  }
  private *recordEntries(record: RecordProjection): Generator<[string, unknown]> {
    for (const entry of this.entries(record.value)) {
      const path = [...record.path, entry.key];
      if (
        record.inventory &&
        entry.key === 'text' &&
        ((path.length === 3 && path[0] === 'files') ||
          (path.length === 5 && path[0] === 'sourceMaps' && path[2] === 'sources'))
      )
        continue;
      yield [entry.key, new RecordProjection(entry.value, record.inventory, path)];
    }
  }
}

function captureFields(operation: ProjectionOperation) {
  const capture = operation.reader.capture;
  return {
    captureId: operation.scalar<string>(capture, 'captureId'),
    captureDigest: operation.scalar<string>(capture, 'digest'),
    coverage: operation.reader.handle.coverage,
    extractionByteBinding: operation.scalar<SourceCapture['extractionByteBinding']>(
      { ref: operation.reader.handle.rootRecordId },
      'extractionByteBinding',
    ),
  };
}
function inventory(operation: ProjectionOperation) {
  const value = operation.field(operation.reader.capture, 'inventory');
  return value ? { inventory: new RecordProjection(value, true) } : {};
}
function sortedFiles(operation: ProjectionOperation, selected?: Set<string>) {
  const files: CapturedFileHandle[] = [];
  let bytes = 0;
  for (const file of operation.files())
    if (!selected || selected.has(file.fileId)) {
      bytes += Buffer.byteLength(JSON.stringify(file));
      operation.metadataCapacity(bytes);
      files.push(file);
    }
  return files.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
}
function sharedPlan(operation: ProjectionOperation, componentIds?: readonly string[]) {
  let wantedBytes = 0;
  for (const id of componentIds ?? []) {
    wantedBytes += Buffer.byteLength(JSON.stringify(id));
    operation.metadataCapacity(wantedBytes);
  }
  const { reader } = operation,
    wanted = componentIds ? new Set(componentIds) : undefined;
  const selected = new Set<string>(),
    owners = new Map<string, { componentId: string; name: string; definition?: string; binding?: string }>();
  let ownerBytes = 0,
    selectedBytes = 0;
  const select = (id: string) => {
    if (!selected.has(id)) {
      selectedBytes += Buffer.byteLength(JSON.stringify(id));
      operation.metadataCapacity(selectedBytes);
      selected.add(id);
    }
  };
  for (const file of operation.files()) {
    const metadata = operation.metadata(file);
    if (!wanted || metadata.componentRefs.some((ref) => wanted.has(ref.componentId))) select(file.fileId);
    for (const ref of metadata.componentRefs)
      if (!wanted || wanted.has(ref.componentId)) {
        const prior = owners.get(ref.componentId);
        const owner = {
          componentId: ref.componentId,
          name: ref.name,
          definition: prior?.definition ?? (ref.roles.includes('definition') ? file.displayPath : undefined),
          binding:
            prior?.binding ??
            (ref.roles.includes('binding') || ref.roles.includes('supplied-source') ? file.displayPath : undefined),
        };
        ownerBytes += Buffer.byteLength(JSON.stringify(owner)) - (prior ? Buffer.byteLength(JSON.stringify(prior)) : 0);
        operation.metadataCapacity(ownerBytes);
        owners.set(ref.componentId, owner);
      }
  }
  for (const location of operation.pages((offset) => reader.referenceLocations(offset)))
    for (const file of operation.files()) if (file.canonicalPath === location.canonicalPath) select(file.fileId);
  for (let changed = true; changed; ) {
    changed = false;
    for (const edge of operation.edges())
      if (selected.has(edge.fromFileId) && edge.targetFileId && !selected.has(edge.targetFileId)) {
        select(edge.targetFileId);
        changed = true;
      }
  }
  const contextIds = new Set<string | undefined>();
  let contextBytes = 0;
  for (const file of operation.files())
    if (selected.has(file.fileId) && !contextIds.has(file.compilerContextId)) {
      contextBytes += Buffer.byteLength(JSON.stringify(file.compilerContextId ?? null));
      operation.metadataCapacity(contextBytes);
      contextIds.add(file.compilerContextId);
    }
  const contextRoot = operation.field(reader.capture, 'compilerContexts'),
    contexts: EvidenceValue[] = [];
  if (contextRoot !== undefined)
    for (const entry of operation.entries(contextRoot))
      if (contextIds.has(operation.scalar<string>(entry.value, 'contextId'))) {
        operation.metadataCapacity((contexts.length + 1) * 80);
        contexts.push(entry.value);
        for (const config of operation.entries(operation.required(entry.value, 'configFiles')))
          select(operation.scalar(config.value, 'fileId'));
      }
  const files = sortedFiles(operation, selected);
  const refs = (ownerId: string) =>
    new ProjectionArray(function* () {
      const reached = new Set<string>();
      let reachedBytes = 0;
      const reach = (id: string) => {
        if (!reached.has(id)) {
          reachedBytes += Buffer.byteLength(JSON.stringify(id));
          operation.metadataCapacity(reachedBytes);
          reached.add(id);
        }
      };
      for (const file of operation.pages((offset) => reader.readOwner(ownerId, offset, 100)))
        if (selected.has(file.fileId))
          for (const ref of operation.metadata(file).componentRefs)
            if (ref.componentId === ownerId)
              for (const role of ref.roles) {
                reach(file.fileId);
                yield { fileId: file.fileId, path: file.displayPath, role, partial: file.kind !== 'full' };
              }
      for (const targetFileId of capturedOutgoingClosure(reader, reached, operation.options.signal)) {
        const file = selected.has(targetFileId) ? reader.fileById(targetFileId) : undefined;
        if (file) yield { fileId: file.fileId, path: file.displayPath, role: 'import', partial: file.kind !== 'full' };
      }
    });
  const fields = captureFields(operation);
  return {
    captureId: fields.captureId,
    captureDigest: fields.captureDigest,
    envelopeId: reader.handle.envelopeId,
    envelopeDigest: reader.handle.digest,
    sessionId: reader.handle.sessionId,
    extractionStepId: reader.handle.extractionStepId,
    coverage: fields.coverage,
    promptCoverage:
      fields.coverage === 'complete-within-declared-bound' && files.some((file) => file.kind !== 'full')
        ? 'partial'
        : fields.coverage,
    extractionByteBinding: fields.extractionByteBinding,
    files: new ProjectionArray(function* () {
      for (const file of files) yield projectCapturedFile(operation.capturedFile(file));
    }),
    ...(contextRoot !== undefined
      ? { compilerContexts: new ProjectionArray(() => contexts.map((value) => new RecordProjection(value))) }
      : {}),
    components: new ProjectionArray(function* () {
      for (const owner of [...owners.values()].sort((a, b) => a.componentId.localeCompare(b.componentId)))
        yield {
          componentId: owner.componentId,
          component: owner.name,
          source: owner.definition ?? owner.binding ?? '',
          refs: refs(owner.componentId),
        };
    }),
    omittedFiles: 0,
    omittedRanges: 0,
    omittedComponents: 0,
    diagnostics: new RecordProjection(operation.required(reader.capture, 'diagnostics')),
    observations: new RecordProjection(reader.observations),
    ...inventory(operation),
  };
}

export function buildCapturedSharedSource(
  reader: CapturedSourceReader,
  componentIds?: readonly string[],
  options: CapturedProjectionOptions = {},
): SharedSource {
  const operation = new ProjectionOperation(reader, options);
  return operation.finish<SharedSource>(sharedPlan(operation, componentIds));
}

export function projectCapturedSourceFile(
  reader: CapturedSourceReader,
  fileId: string,
  options: CapturedProjectionOptions = {},
): SharedSourceFile | undefined {
  const operation = new ProjectionOperation(reader, options);
  const file = reader.fileById(fileId);
  return file ? operation.finish<SharedSourceFile>(projectCapturedFile(operation.capturedFile(file))) : undefined;
}

function capturedExplorationPlan(
  reader: CapturedSourceReader,
  compilerDiagnostics?: unknown,
  options: CapturedProjectionOptions = {},
) {
  const operation = new ProjectionOperation(reader, options),
    shared = sharedPlan(operation),
    fields = captureFields(operation);
  let partial = false;
  for (const file of operation.files()) if (file.kind !== 'full') partial = true;
  const files = sortedFiles(operation).sort((left, right) => left.ordinal - right.ordinal);
  const projectFile = (ordinal: number) => {
    const file = operation.capturedFile(files[ordinal]!);
    const result = {
      fileId: file.fileId,
      ...(file.compilerContextId ? { compilerContextId: file.compilerContextId } : {}),
      path: file.canonicalPath,
      textHash: file.textHash,
      ranges:
        file.captured.kind === 'full'
          ? [{ startLine: 1, endLine: file.captured.text.split('\n').length, text: file.captured.text }]
          : file.captured.kind === 'excerpts'
            ? file.captured.ranges
            : [],
      coverage:
        file.captured.kind === 'full'
          ? 'complete-within-declared-bound'
          : file.captured.kind === 'excerpts'
            ? 'partial'
            : 'unavailable',
      roles: file.roles,
      componentRefs: file.componentRefs,
    };
    nativeFileReferences.set(result, { reader, file: files[ordinal]! });
    return result;
  };
  const result = {
    captureId: fields.captureId,
    captureDigest: fields.captureDigest,
    envelopeId: reader.handle.envelopeId,
    envelopeDigest: reader.handle.digest,
    coverage: fields.coverage,
    promptCoverage: partial ? 'partial' : fields.coverage,
    extractionByteBinding: fields.extractionByteBinding,
    files: new ProjectionArray(
      function* () {
        for (let ordinal = 0; ordinal < files.length; ordinal++) yield projectFile(ordinal);
      },
      files.length,
      projectFile,
    ),
    components: shared.components,
    ...('compilerContexts' in shared ? { compilerContexts: shared.compilerContexts } : {}),
    omittedFiles: 0,
    diagnostics: new ProjectionArray(function* () {
      for (const entry of operation.entries(operation.required(reader.capture, 'diagnostics')))
        yield new RecordProjection(entry.value);
      if (compilerDiagnostics) yield { kind: 'compiler-run', diagnostics: compilerDiagnostics };
    }),
    observations: new RecordProjection(reader.observations),
    ...inventory(operation),
  };
  return { operation, result };
}

export function projectCapturedExplorationSource(
  reader: CapturedSourceReader,
  compilerDiagnostics?: unknown,
  options: CapturedProjectionOptions = {},
): ExplorationSourceInput {
  const { operation, result } = capturedExplorationPlan(reader, compilerDiagnostics, options);
  const output = operation.finish<ExplorationSourceInput>(result);
  if (compilerDiagnostics) {
    operation.check();
    output.diagnostics[output.diagnostics.length - 1] = {
      kind: 'compiler-run',
      diagnostics: structuredClone(compilerDiagnostics),
    };
    operation.check();
  }
  return output;
}

export function borrowCapturedExplorationSource(
  reader: CapturedSourceReader,
  compilerDiagnostics?: unknown,
  options: CapturedProjectionOptions = {},
): ExplorationSourceInput {
  const { operation, result } = capturedExplorationPlan(reader, compilerDiagnostics, options);
  return operation.view(result) as ExplorationSourceInput;
}

export function buildCapturedSelectionEvidenceInline(
  reader: CapturedSourceReader,
  options: CapturedProjectionOptions = {},
): string {
  const operation = new ProjectionOperation(reader, options),
    fields = captureFields(operation),
    files = sortedFiles(operation);
  const contexts = operation.field(reader.capture, 'compilerContexts'),
    caller = operation.field(reader.observations, 'callerCoverage'),
    references = operation.field(reader.observations, 'referenceIndexes');
  const payload = {
    readiness: 'ready',
    captureId: fields.captureId,
    captureDigest: fields.captureDigest,
    coverage: fields.coverage,
    promptCoverage:
      fields.coverage === 'complete-within-declared-bound' && files.some((file) => file.kind !== 'full')
        ? 'partial'
        : fields.coverage,
    ...(contexts !== undefined ? { compilerContexts: new RecordProjection(contexts) } : {}),
    compilerContextsOmitted: 0,
    extractionByteBinding: fields.extractionByteBinding,
    observations: {
      accepted: new RecordProjection(operation.required(reader.observations, 'accepted')),
      rejected: new RecordProjection(operation.required(reader.observations, 'rejected')),
      acceptedOmitted: 0,
      rejectedOmitted: 0,
      ...(caller ? { callerCoverage: new RecordProjection(caller) } : {}),
      referenceIndexes: references ? new RecordProjection(references) : [],
    },
    referenceIndexesOmitted: 0,
    callerCoverageOmitted: 0,
    inventoryOmitted: 0,
    ...inventory(operation),
    resolution: new RecordProjection(operation.required(reader.capture, 'resolution')),
    resolutionOmitted: 0,
    diagnostics: new RecordProjection(operation.required(reader.capture, 'diagnostics')),
    diagnosticsOmitted: 0,
    files: new ProjectionArray(function* () {
      for (const handle of files) {
        const file = operation.capturedFile(handle);
        const captured =
          file.captured.kind === 'full'
            ? { kind: 'full', startLine: 1, endLine: file.captured.text.split('\n').length, text: file.captured.text }
            : file.captured.kind === 'excerpts'
              ? {
                  kind: 'excerpt',
                  startLine: file.captured.ranges[0]?.startLine ?? 1,
                  endLine: file.captured.ranges.at(-1)?.endLine ?? 1,
                  text: file.captured.ranges.map((range) => range.text).join('\n'),
                }
              : { kind: 'unavailable', reason: file.captured.reason };
        yield {
          fileId: file.fileId,
          ...(file.compilerContextId ? { compilerContextId: file.compilerContextId } : {}),
          path: file.displayPath,
          textHash: file.textHash,
          roles: file.roles,
          componentRefs: file.componentRefs,
          captured,
        };
      }
    }),
    filesOmitted: 0,
  };
  return operation.finish<string>(payload, true, false);
}
