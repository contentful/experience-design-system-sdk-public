import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openSync, closeSync, readSync } from 'node:fs';
import { join } from 'node:path';
import {
  capturedStorePath,
  openCapturedSource,
  type CapturedSourceReader,
} from '../../persistence/src/session/repositories/source-evidence-store/reader.js';
import type { CapturedExplorationViewBinding } from '../captured-view-binding.js';
import type { EvidenceCatalogPage, EvidenceRecord, EvidenceRecordLocation, EvidenceValue } from './types.js';
import type { StreamingEvidenceWriter } from './stream-write.js';
import { EvidenceRecordIndex, type CapturedScalarTextRecord } from './record-index.js';
import { streamEvidenceEntries } from './stream-record.js';
import type { ExtractionSourceDiagnosticsRead } from '../../persistence/src/session/repositories/extraction-diagnostics-read.js';

export interface CapturedEvidenceReference {
  format: 'captured-evidence-view-v1';
  binding: CapturedExplorationViewBinding;
  physicalIdentity: string;
  sourcePointer: string;
  roots: string[];
}
const object = (value: EvidenceValue): value is { ref: string } => value !== null && typeof value === 'object';
function field(reader: CapturedSourceReader, value: EvidenceValue, key: string): EvidenceValue {
  const result = reader.codec.field(value, key);
  if (result === undefined) throw new Error(`Missing captured evidence field: ${key}`);
  return result;
}

export function createCapturedEvidenceEncoding(
  binding: CapturedExplorationViewBinding,
  reader: CapturedSourceReader,
  compilerDiagnostics: ExtractionSourceDiagnosticsRead,
  candidateFree: boolean | undefined,
  index: EvidenceRecordIndex,
  sourcePointer: string,
) {
  const roots = new Set<string>();
  const files = field(reader, reader.capture, 'files');
  if (!object(files)) throw new Error('Expected captured file inventory');
  roots.add(files.ref);
  const external = (value: EvidenceValue): EvidenceValue => {
    if (object(value)) roots.add(value.ref);
    return value;
  };
  const textReference = (owner: EvidenceValue, key: string): EvidenceValue => {
    const text = field(reader, owner, key);
    if (object(text)) return text;
    if (typeof text !== 'string' || !object(owner)) throw new Error('Expected original captured text');
    const bytes = JSON.stringify({ kind: 'text', entries: [text] });
    const recordId = createHash('sha256').update(bytes).digest('hex');
    index.addCapturedScalar({ recordId, owner: owner.ref, key, bytes: Buffer.byteLength(bytes) });
    return { ref: recordId };
  };
  const entries = (writer: StreamingEvidenceWriter, value: Record<string, EvidenceValue>) =>
    writer.encodeEntries(
      'object',
      Object.entries(value).map(([key, value]) => ({ key, value })),
    );
  const inventory = (writer: StreamingEvidenceWriter, value: EvidenceValue, path: string[] = []): EvidenceValue => {
    if (!object(value)) return value;
    const transformed =
      path.length === 0 || (path[0] === 'files' && path.length <= 2) || (path[0] === 'sourceMaps' && path.length <= 4);
    if (!transformed) return external(value);
    const kind = reader.codec.descriptor(value).kind;
    if (kind === 'text') return external(value);
    return writer.encodeEntries(
      kind,
      (function* () {
        for (const entry of reader.codec.entries(value)) {
          const child = [...path, entry.key];
          if (
            entry.key === 'text' &&
            ((child.length === 3 && child[0] === 'files') ||
              (child.length === 5 && child[0] === 'sourceMaps' && child[2] === 'sources'))
          )
            continue;
          yield { key: entry.key, value: inventory(writer, entry.value, child) };
        }
      })(),
    );
  };
  const compilerRun = (writer: StreamingEvidenceWriter): EvidenceValue => {
    const modules = reader.codec.field(reader.observations, 'modules');
    if (compilerDiagnostics.status !== 'available' || modules === undefined)
      return writer.encode({ kind: 'compiler-run', diagnostics: compilerDiagnostics });
    const diagnostics = compilerDiagnostics.diagnostics as unknown as Record<string, unknown>;
    return entries(writer, {
      kind: 'compiler-run',
      diagnostics: entries(writer, {
        status: compilerDiagnostics.status,
        diagnostics: entries(
          writer,
          Object.fromEntries(
            Object.keys(diagnostics).map((key) => [
              key,
              key === 'modules' ? external(modules) : writer.encode(diagnostics[key]),
            ]),
          ),
        ),
      }),
    });
  };
  const encodeFiles = (writer: StreamingEvidenceWriter) =>
    writer.encodeEntries(
      'array',
      (function* () {
        let offset: number | null = 0;
        while (offset !== null) {
          const page = reader.pageFiles(offset, 100);
          for (const file of page.entries) {
            const root = { ref: file.recordId },
              captured = field(reader, root, 'captured');
            const ranges: EvidenceValue[] = [];
            if (file.kind === 'full') {
              const endLine = reader.fullFileBounds(file).lines;
              ranges.push(entries(writer, { startLine: 1, endLine, text: textReference(captured, 'text') }));
            } else if (file.kind === 'excerpts') {
              for (const range of reader.codec.entries(field(reader, captured, 'ranges')))
                ranges.push(
                  entries(writer, {
                    startLine: field(reader, range.value, 'startLine'),
                    endLine: field(reader, range.value, 'endLine'),
                    text: textReference(range.value, 'text'),
                  }),
                );
            }
            const values: Record<string, EvidenceValue> = {
              fileId: file.fileId,
              ...(file.compilerContextId ? { compilerContextId: file.compilerContextId } : {}),
              path: file.canonicalPath,
              textHash: file.textHash,
              ranges: writer.encodeEntries(
                'array',
                ranges.map((value, ordinal) => ({ key: String(ordinal), value })),
              ),
              coverage:
                file.kind === 'full'
                  ? 'complete-within-declared-bound'
                  : file.kind === 'excerpts'
                    ? 'partial'
                    : 'unavailable',
              roles: field(reader, root, 'roles'),
              componentRefs: field(reader, root, 'componentRefs'),
            };
            yield { key: String(file.ordinal), value: entries(writer, values) };
          }
          offset = page.nextOffset;
        }
      })(),
    );
  return {
    accepts: (id: string) => {
      if (index.capturedScalar(id)) return true;
      try {
        reader.codec.descriptor({ ref: id });
        return true;
      } catch {
        return false;
      }
    },
    reference: (): CapturedEvidenceReference => ({
      format: 'captured-evidence-view-v1',
      sourcePointer,
      binding,
      physicalIdentity: reader.codec.physicalIdentity(),
      roots: [...roots],
    }),
    encode: (source: Record<string, unknown>, writer: StreamingEvidenceWriter) =>
      reader.withStableSnapshot(() =>
        writer.encodeEntries(
          'object',
          (function* () {
            for (const key of Object.keys(source)) {
              let value: EvidenceValue;
              if (key === 'files') value = encodeFiles(writer);
              else if (key === 'observations' && !candidateFree) value = external(reader.observations);
              else if (key === 'diagnostics') {
                const captured = [...reader.codec.entries(field(reader, reader.capture, 'diagnostics'))];
                value = writer.encodeEntries(
                  'array',
                  (function* () {
                    for (const entry of captured) yield { key: entry.key, value: external(entry.value) };
                    yield { key: String(captured.length), value: compilerRun(writer) };
                  })(),
                );
              } else if (key === 'inventory') value = inventory(writer, field(reader, reader.capture, 'inventory'));
              else if (key === 'compilerContexts') {
                const ids = new Set<string | undefined>();
                let offset: number | null = 0;
                while (offset !== null) {
                  const page = reader.pageFiles(offset, 100);
                  for (const file of page.entries) ids.add(file.compilerContextId);
                  offset = page.nextOffset;
                }
                const contexts = field(reader, reader.capture, 'compilerContexts');
                value = writer.encodeEntries(
                  'array',
                  (function* () {
                    let ordinal = 0;
                    for (const entry of reader.codec.entries(contexts))
                      if (ids.has(String(field(reader, entry.value, 'contextId'))))
                        yield { key: String(ordinal++), value: external(entry.value) };
                  })(),
                );
              } else value = writer.encode(source[key]);
              yield { key, value };
            }
          })(),
        ),
      ),
  };
}

export class CapturedEvidenceView {
  readonly db: DatabaseSync;
  readonly reader: CapturedSourceReader;
  readonly recordsPath: string;
  private readonly fd: number;
  private readonly index: EvidenceRecordIndex;
  private readonly admitted = new Set<string>();
  private closed = false;
  constructor(
    readonly reference: CapturedEvidenceReference,
    directory: string,
    private readonly signal?: AbortSignal,
  ) {
    if (
      reference.format !== 'captured-evidence-view-v1' ||
      !Array.isArray(reference.roots) ||
      reference.roots.some((id) => !/^[a-f0-9]{64}$/.test(id))
    )
      throw new Error('Invalid captured evidence reference');
    this.db = new DatabaseSync(reference.binding.dbPath, { readOnly: true });
    const opened = openCapturedSource(this.db, reference.binding.sessionId, reference.binding.handle, { signal });
    if (opened.readiness !== 'ready') {
      this.db.close();
      throw new Error(`Captured evidence unavailable: ${opened.reason}`);
    }
    this.reader = opened.authority;
    for (const id of reference.roots) this.admitted.add(id);
    this.recordsPath = join(capturedStorePath(this.db, this.reader.handle.storeId), 'records.jsonl');
    try {
      this.assertCurrent();
      this.index = new EvidenceRecordIndex(directory, 'read');
      this.fd = openSync(this.recordsPath, 'r');
    } catch (error) {
      this.reader.close();
      this.db.close();
      throw error;
    }
  }
  assertCurrent(): void {
    if (this.closed) throw new Error('Captured evidence view is closed');
    this.signal?.throwIfAborted();
    this.reader.assertCurrent();
    if (this.reader.codec.physicalIdentity() !== this.reference.physicalIdentity)
      throw new Error('Changed captured evidence physical identity');
  }
  private scalar(id: string) {
    return this.index.capturedScalar(id);
  }
  private scalarRecord(entry: CapturedScalarTextRecord): EvidenceRecord {
    const text = field(this.reader, { ref: entry.owner }, entry.key);
    if (typeof text !== 'string') throw new Error('Changed captured scalar text');
    const record: EvidenceRecord = { kind: 'text', entries: [text] };
    const bytes = JSON.stringify(record);
    if (Buffer.byteLength(bytes) !== entry.bytes || createHash('sha256').update(bytes).digest('hex') !== entry.recordId)
      throw new Error('Changed captured scalar text');
    return record;
  }
  private authorize(id: string): void {
    this.assertCurrent();
    if (this.scalar(id) || this.admitted.has(id)) return;
    const visit = (value: EvidenceValue, depth: number): boolean => {
      if (!object(value)) return false;
      if (depth > 128) throw new Error('Captured evidence nesting exceeds admitted depth');
      if (this.admitted.size < 4096) this.admitted.add(value.ref);
      if (value.ref === id) return true;
      if (this.reader.codec.descriptor(value).kind === 'text') return false;
      for (const entry of this.reader.codec.entries(value)) if (visit(entry.value, depth + 1)) return true;
      return false;
    };
    if (!this.reference.roots.some((root) => visit({ ref: root }, 0)))
      throw new Error('Native record is outside this evidence view');
  }
  location(id: string): EvidenceRecordLocation {
    this.authorize(id);
    const scalar = this.scalar(id);
    return scalar ? { offset: 0, bytes: scalar.bytes, kind: 'text', count: 1 } : this.reader.describeRecord(id);
  }
  *entries(id: string) {
    const location = this.location(id),
      scalar = this.scalar(id);
    if (scalar) yield { key: '0', value: (this.scalarRecord(scalar).entries as string[])[0]! };
    else
      for (const entry of streamEvidenceEntries(this.fd, id, location, this.signal)) {
        if (object(entry.value) && this.admitted.size < 4096) this.admitted.add(entry.value.ref);
        yield entry;
      }
    this.assertCurrent();
  }
  record(id: string): EvidenceRecord {
    const location = this.location(id),
      scalar = this.scalar(id);
    if (scalar) return this.scalarRecord(scalar);
    const bytes = Buffer.alloc(location.bytes);
    let loaded = 0;
    while (loaded < bytes.length) {
      this.signal?.throwIfAborted();
      const count = readSync(this.fd, bytes, loaded, bytes.length - loaded, location.offset + loaded);
      if (!count) throw new Error('Incomplete captured evidence record');
      loaded += count;
    }
    this.assertCurrent();
    if (createHash('sha256').update(bytes).digest('hex') !== id) throw new Error('Changed captured evidence record');
    return JSON.parse(bytes.toString('utf8')) as EvidenceRecord;
  }
  scalarBytes(id: string): Buffer | undefined {
    this.authorize(id);
    const scalar = this.scalar(id);
    return scalar ? Buffer.from(JSON.stringify(this.scalarRecord(scalar))) : undefined;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      closeSync(this.fd);
    } finally {
      this.index.close();
      try {
        this.reader.close();
      } finally {
        this.db.close();
      }
    }
  }
}

export function readCapturedFileCatalog(
  reader: CapturedSourceReader,
  pointer: string,
  owner: { componentId?: EvidenceValue; source?: EvidenceValue; sourcePath?: EvidenceValue } | undefined,
  offset = 0,
  limit = 20,
  sourcePointer = '/sourceInput',
): EvidenceCatalogPage {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error('Expected nonnegative offset and positive catalog page size');
  return reader.withStableSnapshot(() => {
    const entries: EvidenceCatalogPage['entries'] = [];
    let total = 0,
      scan: number | null = 0,
      bytes = 1024;
    while (scan !== null) {
      const page = reader.pageFiles(scan, 100);
      for (const file of page.entries) {
        if (owner) {
          const refs = reader.codec.materialize(field(reader, { ref: file.recordId }, 'componentRefs')) as Array<{
            componentId: string;
            roles: string[];
          }>;
          if (
            !refs.some(
              (ref) =>
                typeof owner.componentId === 'string' &&
                ref.componentId === owner.componentId &&
                ref.roles.includes('definition'),
            ) &&
            ![owner.source, owner.sourcePath].includes(file.canonicalPath)
          )
            continue;
        }
        const ordinal = total++;
        if (ordinal < offset || entries.length >= Math.min(limit, 100)) continue;
        const entry = {
          fileId: file.fileId,
          path: file.canonicalPath,
          pointer: `${sourcePointer}/files/${file.ordinal}`,
          coverage:
            file.kind === 'full'
              ? 'complete-within-declared-bound'
              : file.kind === 'excerpts'
                ? 'partial'
                : 'unavailable',
        };
        const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (bytes + size > 64 * 1024) continue;
        bytes += size;
        entries.push(entry);
      }
      scan = page.nextOffset;
    }
    return {
      operation: 'catalog',
      pointer,
      total,
      offset,
      nextOffset: offset + entries.length < total ? offset + entries.length : null,
      unread: Math.max(0, total - offset - entries.length),
      complete: offset === 0 && entries.length === total,
      entries,
    };
  });
}
