import { SourceRecordRetrievalCache, copyRecordEntry } from './record-retrieval-cache.js';
import { createSourceAccessProfile, type SourceAccessProfile } from '../../../../../profiling/source-access-profile.js';
import { startImportWorkTiming, type ImportWorkTiming } from '../../../../../profiling/work-timing.js';
import { createHash } from 'node:crypto';
import { closeSync, openSync, fstatSync, statSync, readFileSync, type BigIntStats } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { EvidenceRecordIndex } from '../../../../../source-evidence/indexed-evidence/record-index.js';
import { streamEvidenceEntries } from '../../../../../source-evidence/indexed-evidence/stream-record.js';
import type { EvidenceValue, EvidenceRecordLocation } from '../../../../../source-evidence/indexed-evidence/types.js';
import { SOURCE_UNIT_BYTES } from './types.js';
import {
  isGenerationMemoryObservation,
  observeGenerationMemoryBound,
} from '../../../../../memory/generation-memory-mode.js';
import { countPreparation, preparationOperation } from '../../../../../profiling/preparation-counters.js';

const DIGEST_CHUNK_UNITS = 64 * 1024;

export function recordId(value: EvidenceValue): string {
  if (!value || typeof value !== 'object' || !/^[a-f0-9]{64}$/.test(value.ref))
    throw new Error('Expected a captured source record');
  return value.ref;
}

export class ExactSourceCodec {
  private readonly index: EvidenceRecordIndex;
  private readonly fd: number;
  private closed = false;
  private digestTiming?: ImportWorkTiming;
  private readonly retrievalCache = new SourceRecordRetrievalCache();
  private cacheDepth = 0;
  private cacheGeneration = 0;
  private cacheIdentity?: string;
  withStableCache<T>(read: () => T): T {
    this.assertOpen();
    if (this.cacheDepth > 0) return read();
    const identity = this.physicalIdentity();
    if (identity !== this.cacheIdentity) {
      this.retrievalCache.clear();
      this.cacheIdentity = identity;
    }
    this.cacheGeneration++;
    this.cacheDepth++;
    let complete = false;
    try {
      const value = read();
      if (value !== null && typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function')
        throw new Error('Captured cache scope must be synchronous');
      if (this.physicalIdentity() !== identity) throw new Error('Changed captured source physical identity');
      complete = true;
      return value;
    } finally {
      this.cacheDepth--;
      this.retrievalCache.abortPending();
      if (!complete) {
        this.retrievalCache.clear();
        this.cacheIdentity = undefined;
      }
    }
  }
  readonly access?: SourceAccessProfile;
  constructor(
    readonly directory: string,
    private readonly signal?: AbortSignal,
  ) {
    this.index = new EvidenceRecordIndex(directory, 'read');
    try {
      this.fd = openSync(join(directory, 'records.jsonl'), 'r');
      this.access = createSourceAccessProfile();
    } catch (error) {
      this.index.close();
      throw error;
    }
  }
  physicalIdentity(): string {
    this.assertOpen();
    const identity = (entry: BigIntStats) =>
      [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].map(String).join(':');
    const optional = (name: string): string => {
      try {
        return identity(statSync(join(this.directory, name), { bigint: true }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
        throw error;
      }
    };
    return [
      identity(fstatSync(this.fd, { bigint: true })),
      optional('records.jsonl'),
      optional('record-index.sqlite'),
      optional('record-index.sqlite-wal'),
      optional('record-index.sqlite-journal'),
      optional('manifest.json'),
    ].join('|');
  }
  validateManifest(expectedRoot: string): void {
    this.assertOpen();
    const path = join(this.directory, 'manifest.json');
    if (statSync(path).size > 65536) throw new Error('Captured source manifest exceeds metadata budget');
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
      version: number;
      root: { ref: string };
      recordCount: number;
    };
    if (
      (manifest.version !== 2 && manifest.version !== 3) ||
      manifest.root?.ref !== expectedRoot ||
      !Number.isSafeInteger(manifest.recordCount) ||
      manifest.recordCount < 1
    )
      throw new Error('Invalid captured source manifest');
    const db = new DatabaseSync(join(this.directory, 'record-index.sqlite'), { readOnly: true });
    try {
      db.exec('PRAGMA cache_size=-2048; PRAGMA mmap_size=0');
      const row = db
        .prepare(
          'SELECT count(*) AS n,max(offset+bytes) AS end,EXISTS(SELECT 1 FROM records WHERE id=?) AS root FROM records',
        )
        .get(expectedRoot)!;
      if (row.n !== manifest.recordCount) throw new Error('Changed captured source manifest count');
      if (row.root !== 1 || Number(row.end) > fstatSync(this.fd).size)
        throw new Error('Inconsistent captured source record index');
    } finally {
      db.close();
    }
  }
  private assertOpen(): void {
    if (this.closed) throw new Error('Captured source reader is closed');
    this.signal?.throwIfAborted();
  }
  descriptor(value: EvidenceValue) {
    this.assertOpen();
    const id = recordId(value);
    const cached = this.cacheDepth > 0 ? this.retrievalCache.get(id) : undefined;
    if (cached) return { ...cached.location };
    const lookup = () => this.index.get(id);
    const location = this.digestTiming ? this.digestTiming.measure('indexLookupMs', lookup) : lookup();
    this.digestTiming?.count('lookupCount');
    if (!location) throw new Error('Missing captured source record');
    return location;
  }
  *entries(value: EvidenceValue) {
    yield* this.entriesAt(value, this.descriptor(value));
  }
  private *entriesAt(value: EvidenceValue, location: EvidenceRecordLocation) {
    this.assertOpen();
    const id = recordId(value);
    const generation = this.cacheDepth > 0 ? this.cacheGeneration : undefined;
    const assertScope = () => {
      this.assertOpen();
      if (generation !== undefined && (!this.cacheDepth || generation !== this.cacheGeneration))
        throw new Error('Captured record iterator escaped its source scope');
    };
    this.digestTiming?.count('recordVisits');
    if (this.access) {
      const note = () => this.access!.recordVisit(id, location.offset, location.bytes);
      if (this.digestTiming) this.digestTiming.measure('accessMetricsMs', note);
      else note();
    }
    const cached = this.cacheDepth > 0 ? this.retrievalCache.get(id) : undefined;
    if (cached) {
      if (
        cached.location.offset !== location.offset ||
        cached.location.bytes !== location.bytes ||
        cached.location.kind !== location.kind ||
        cached.location.count !== location.count
      )
        throw new Error('Changed cached source record descriptor');
      this.digestTiming?.count('recordCacheHits');
      if (this.access) {
        const note = () => this.access!.recordCacheHit(id);
        if (this.digestTiming) this.digestTiming.measure('accessMetricsMs', note);
        else note();
      }
      const release = this.retrievalCache.pin();
      try {
        for (const entry of cached.entries) {
          assertScope();
          yield copyRecordEntry(entry);
        }
        assertScope();
      } finally {
        release();
      }
      return;
    }
    this.digestTiming?.count('recordCacheMisses');
    const candidate = this.cacheDepth > 0 ? this.retrievalCache.candidate(id, location) : undefined;
    let count = 0;
    try {
      for (const entry of streamEvidenceEntries(this.fd, id, location, this.signal, this.digestTiming, this.access)) {
        assertScope();
        count++;
        if (candidate) this.retrievalCache.capture(candidate, entry);
        yield entry;
      }
      assertScope();
      if (count !== location.count) throw new Error('Changed captured source record count');
      if (this.cacheDepth > 0 && this.retrievalCache.complete(id, candidate))
        this.digestTiming?.count('recordCacheAdmissions');
    } finally {
      this.retrievalCache.release(candidate);
    }
  }
  field(value: EvidenceValue, key: string): EvidenceValue | undefined {
    return this.withStableCache(() => {
      const location = this.descriptor(value);
      if (location.kind !== 'object') throw new Error('Expected captured source object');
      let found: EvidenceValue | undefined;
      for (const entry of this.entriesAt(value, location)) if (entry.key === key) found = entry.value;
      return found;
    });
  }
  private json(value: unknown): string {
    this.digestTiming?.count('encodedValues');
    return this.digestTiming
      ? this.digestTiming.measure('jsonEncodeMs', () => JSON.stringify(value))
      : JSON.stringify(value);
  }
  *fragments(value: EvidenceValue, omitKey?: string): Generator<string> {
    const parts: string[] = [];
    this.expand(value, omitKey, 0, (part) => parts.push(part));
    yield* parts;
  }
  private expand(value: EvidenceValue, omitKey: string | undefined, depth: number, emit: (part: string) => void): void {
    this.assertOpen();
    if (
      depth > 128 &&
      !observeGenerationMemoryBound({
        bound: 'measurement-depth',
        scope: 'estimate',
        operation: 'captured-source-json',
        observedCount: depth,
        limitCount: 128,
      })
    )
      throw new Error('Captured source exceeds supported nesting depth');
    if (value === null || typeof value !== 'object') {
      emit(this.json(value));
      return;
    }
    const location = this.descriptor(value);
    const kind = location.kind;
    if (kind === 'text') {
      emit('"');
      let pending = '';
      for (const entry of this.entriesAt(value, location)) {
        const text = pending + String(entry.value);
        const code = text.charCodeAt(text.length - 1);
        pending = code >= 0xd800 && code <= 0xdbff ? text.slice(-1) : '';
        emit(this.json(pending ? text.slice(0, -1) : text).slice(1, -1));
      }
      if (pending) emit(this.json(pending).slice(1, -1));
      emit('"');
      return;
    }
    emit(kind === 'array' ? '[' : '{');
    let count = 0;
    for (const entry of this.entriesAt(value, location)) {
      if (kind === 'object' && entry.key === omitKey) continue;
      if (count++) emit(',');
      if (kind === 'object') emit(this.json(entry.key) + ':');
      this.expand(entry.value, undefined, depth + 1, emit);
    }
    emit(kind === 'array' ? ']' : '}');
  }
  digest(value: EvidenceValue, omitKey?: string): string {
    countPreparation('digestPasses');
    return preparationOperation('source-digest', () =>
      this.withStableCache(() => {
        const timing = startImportWorkTiming(
          omitKey === undefined ? 'source.digest.envelope' : 'source.digest.capture',
        );
        const releaseAccess = this.access?.scope(omitKey === undefined ? 'envelope' : 'capture');
        const previous = this.digestTiming;
        this.digestTiming = timing;
        const hash = createHash('sha256');
        let fragments = 0;
        let status: 'success' | 'error' | 'cancelled' = 'success';
        try {
          let pending = '';
          const flush = () => {
            if (!pending) return;
            const fragment = pending;
            pending = '';
            if (timing) {
              timing.measure('logicalHashMs', () => hash.update(fragment));
              timing.measure('bookkeepingMs', () => {
                timing.count('hashUpdates');
                timing.count('hashedBytes', Buffer.byteLength(fragment));
              });
            } else hash.update(fragment);
            if (++fragments === 1024) {
              countPreparation('digestFragments', fragments);
              fragments = 0;
            }
          };
          const emit = (part: string) => {
            pending += part;
            if (pending.length >= DIGEST_CHUNK_UNITS) flush();
          };
          if (timing) timing.measure('traversalMs', () => this.expand(value, omitKey, 0, emit));
          else this.expand(value, omitKey, 0, emit);
          flush();
          const digest = timing ? timing.measure('logicalHashMs', () => hash.digest('hex')) : hash.digest('hex');
          countPreparation('digestCompletions');
          return digest;
        } catch (error) {
          status = error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'error';
          throw error;
        } finally {
          releaseAccess?.();
          this.digestTiming = previous;
          const cache = this.retrievalCache.stats();
          timing?.count('recordCacheBytes', cache.bytes);
          timing?.count('recordFrequencyBytes', cache.frequencyBytes);
          timing?.count('recordCachePendingBytes', cache.pendingBytes);
          timing?.end(status);
          countPreparation('digestFragments', fragments);
        }
      }),
    );
  }
  materialize(value: EvidenceValue, maximumBytes = SOURCE_UNIT_BYTES): unknown {
    if (
      !Number.isSafeInteger(maximumBytes) ||
      maximumBytes < 1 ||
      (maximumBytes > SOURCE_UNIT_BYTES && !isGenerationMemoryObservation())
    )
      throw new Error('Invalid captured source unit budget');
    return this.withStableCache(() => {
      let text = '';
      let bytes = 0;
      this.expand(value, undefined, 0, (fragment) => {
        bytes += Buffer.byteLength(fragment);
        if (
          bytes > maximumBytes &&
          !observeGenerationMemoryBound({
            bound: 'transport-bytes',
            scope: 'result',
            operation: 'captured-source-unit',
            observedBytes: bytes,
            limitBytes: maximumBytes,
          })
        )
          throw new Error('Captured source unit requires unsupported full expansion');
        text += fragment;
      });
      return JSON.parse(text) as unknown;
    });
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.retrievalCache.clear();
    this.access?.close();
    try {
      closeSync(this.fd);
    } finally {
      this.index.close();
    }
  }
}
