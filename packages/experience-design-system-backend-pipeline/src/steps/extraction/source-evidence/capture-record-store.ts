import type { CapturedSourceWriter } from '../../../persistence/src/session/repositories/source-evidence-store/writer.js';
import {
  SOURCE_UNIT_BYTES,
  type StagedTextHandle,
} from '../../../persistence/src/session/repositories/source-evidence-store/types.js';
import { ImportMemoryCapacityError } from '../../../memory/evidence-memory-errors.js';
import type { CaptureMap, CaptureList, ReadResult } from './capture-core.js';
import type { CapturedSourceFile } from './types.js';

export type RecordedCapturedFile = Omit<CapturedSourceFile, 'captured'> & {
  captured:
    | { kind: 'full'; text: StagedTextHandle }
    | { kind: 'excerpts'; ranges: Array<{ startLine: number; endLine: number; text: StagedTextHandle }> }
    | { kind: 'unavailable'; reason: string };
};

type Codec<V> = { encode(value: V, key: string): unknown; decode(value: unknown): V };
function encodeMetadata(value: unknown): unknown {
  if (value === undefined) return ['undefined'];
  if (value instanceof Set) return ['set', [...value].map(encodeMetadata)];
  if (value instanceof Map) return ['map', [...value].map(([key, item]) => [key, encodeMetadata(item)])];
  if (Array.isArray(value)) return ['array', value.map(encodeMetadata)];
  if (value && typeof value === 'object')
    return ['object', Object.entries(value).map(([key, item]) => [key, encodeMetadata(item)])];
  return ['scalar', value];
}
function decodeMetadata(value: unknown): unknown {
  const [kind, body] = value as [string, unknown];
  if (kind === 'undefined') return undefined;
  if (kind === 'scalar') return body;
  if (kind === 'array') return (body as unknown[]).map(decodeMetadata);
  if (kind === 'set') return new Set((body as unknown[]).map(decodeMetadata));
  const entries = (body as [string, unknown][]).map(([key, item]) => [key, decodeMetadata(item)] as const);
  return kind === 'map' ? new Map(entries) : Object.fromEntries(entries);
}

export class CaptureRecordWorkingStore {
  private readonly issuedTexts = new WeakMap<object, StagedTextHandle>();
  constructor(
    readonly writer: CapturedSourceWriter,
    readonly maximumFileBytes = SOURCE_UNIT_BYTES,
  ) {
    if (!Number.isSafeInteger(maximumFileBytes) || maximumFileBytes <= 0 || maximumFileBytes > SOURCE_UNIT_BYTES)
      throw new RangeError('Invalid captured compiler file admission');
  }
  stage(text: string, startLine = 1, codeUnitOffset: number | null = 0): StagedTextHandle {
    function* chunks() {
      for (let start = 0; start < text.length; start += 4096) yield text.slice(start, start + 4096);
    }
    return this.writer.stageText(chunks(), { startLine, codeUnitOffset });
  }
  read(handle: StagedTextHandle): string {
    if (handle.utf8Bytes > this.maximumFileBytes)
      throw new ImportMemoryCapacityError(
        'measurement-limit',
        this.maximumFileBytes,
        process.memoryUsage.rss(),
        'Captured compiler file exceeds its admitted byte budget.',
      );
    const lease = this.writer.openStagedText(handle);
    try {
      return lease.readAll(this.maximumFileBytes);
    } finally {
      lease.close();
    }
  }
  attach(value: object, key: string, handle: StagedTextHandle): void {
    this.issuedTexts.set(value, handle);
    Object.defineProperty(value, key, { enumerable: true, get: () => this.read(handle) });
  }
  textHandle(value: object): StagedTextHandle | undefined {
    return this.issuedTexts.get(value);
  }
  private codec<V>(name: string): Codec<V> {
    if (name === 'reads')
      return {
        encode: (value) => {
          const read = value as ReadResult;
          return 'text' in read ? { ...read, text: this.textHandle(read) ?? this.stage(read.text) } : read;
        },
        decode: (value) => {
          const read = value as ReadResult;
          if ('text' in read) this.attach(read, 'text', read.text as unknown as StagedTextHandle);
          return read as V;
        },
      };
    if (name === 'compilerSources')
      return {
        encode: (value) => {
          const source = value as { content: string };
          return { ...source, content: this.textHandle(source) ?? this.stage(source.content) };
        },
        decode: (value) => {
          const source = value as { content: StagedTextHandle };
          const handle = source.content;
          this.attach(source, 'content', handle);
          return source as V;
        },
      };
    if (name === 'files')
      return {
        encode: (value, path) => {
          const file = value as CapturedSourceFile;
          if (file.captured.kind === 'full') {
            const read = this.writer.stagedFile(`capture:reads:${path}`)?.value as
              | { text?: StagedTextHandle }
              | undefined;
            return {
              ...file,
              captured: {
                kind: 'full',
                text: this.textHandle(file.captured) ?? read?.text ?? this.stage(file.captured.text),
              },
            };
          }
          if (file.captured.kind === 'excerpts')
            return {
              ...file,
              captured: {
                ...file.captured,
                ranges: file.captured.ranges.map((range) => ({
                  ...range,
                  text: this.textHandle(range) ?? this.stage(range.text, range.startLine, null),
                })),
              },
            };
          return file;
        },
        decode: (value) => {
          const file = value as CapturedSourceFile;
          if (file.captured.kind === 'full')
            this.attach(file.captured, 'text', file.captured.text as unknown as StagedTextHandle);
          else if (file.captured.kind === 'excerpts')
            for (const range of file.captured.ranges)
              this.attach(range, 'text', range.text as unknown as StagedTextHandle);
          return file as V;
        },
      };
    return { encode: encodeMetadata, decode: (value) => decodeMetadata(value) as V };
  }
  map<V>(name: string): CaptureMap<V> {
    const codec = this.codec<V>(name),
      prefix = `capture:${name}:`,
      keys = `capture:mapKeys:${name}:`,
      writer = this.writer;
    let size = 0;
    const keyAt = (ordinal: number) => writer.stagedFile(keys + ordinal)!.key as string;
    const read = (key: string) => {
      const row = writer.stagedFile(prefix + key);
      return row ? codec.decode(row.value) : undefined;
    };
    return {
      get size() {
        return size;
      },
      has: (key) => writer.stagedFile(prefix + key) !== undefined,
      get: read,
      set: (key, value) => {
        if (!writer.stagedFile(prefix + key)) writer.stageFile(keys + size++, { key });
        writer.stageFile(prefix + key, { value: codec.encode(value, key) });
      },
      *values() {
        for (let ordinal = 0; ordinal < size; ordinal++) yield read(keyAt(ordinal))!;
      },
      *[Symbol.iterator]() {
        for (let ordinal = 0; ordinal < size; ordinal++) {
          const key = keyAt(ordinal);
          yield [key, read(key)!] as [string, V];
        }
      },
    };
  }
  list<V>(name: string): CaptureList<V> {
    const writer = this.writer;
    let section = `capture:list:${name}:0:`,
      length = 0,
      pass = 0;
    const key = (namespace: string, ordinal: number) => namespace + ordinal;
    const get = (namespace: string, ordinal: number) =>
      decodeMetadata(writer.stagedFile(key(namespace, ordinal))!.value) as V;
    const set = (namespace: string, ordinal: number, value: V) =>
      writer.stageFile(key(namespace, ordinal), { value: encodeMetadata(value) });
    const list: CaptureList<V> = {
      get length() {
        return length;
      },
      push: (...values) => {
        for (const value of values) set(section, length++, value);
        return length;
      },
      find: (predicate) => {
        for (let index = 0; index < length; index++) {
          const value = get(section, index);
          if (predicate(value)) return value;
        }
        return undefined;
      },
      some: (predicate) => {
        for (let index = 0; index < length; index++) if (predicate(get(section, index))) return true;
        return false;
      },
      *[Symbol.iterator]() {
        for (let index = 0; index < length; index++) yield get(section, index);
      },
      sort: (compare) => {
        for (let width = 1; width < length; width *= 2) {
          const target = `capture:list:${name}:${++pass}:`;
          for (let base = 0; base < length; base += width * 2) {
            let left = base,
              right = Math.min(base + width, length),
              output = base;
            const middle = right,
              end = Math.min(base + width * 2, length);
            while (left < middle || right < end) {
              const a = left < middle ? get(section, left) : undefined,
                b = right < end ? get(section, right) : undefined;
              if (right >= end || (left < middle && compare(a!, b!) <= 0)) {
                set(target, output++, a!);
                left++;
              } else {
                set(target, output++, b!);
                right++;
              }
            }
          }
          section = target;
        }
        return list;
      },
    };
    return list;
  }
  recordedFile(path: string): RecordedCapturedFile | undefined {
    return this.writer.stagedFile(`capture:files:${path}`)?.value as RecordedCapturedFile | undefined;
  }
  orderedFiles(files: CaptureMap<CapturedSourceFile>): () => Iterable<CapturedSourceFile> {
    const order = this.list<{ path: string; displayPath: string }>('orderedFiles');
    for (const file of files.values()) order.push({ path: file.canonicalPath, displayPath: file.displayPath });
    order.sort((left, right) => left.displayPath.localeCompare(right.displayPath));
    return function* () {
      for (const entry of order) yield files.get(entry.path)!;
    };
  }
}
