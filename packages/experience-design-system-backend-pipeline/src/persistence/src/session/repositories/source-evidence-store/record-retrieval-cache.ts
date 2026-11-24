import { BoundedResidentCache } from '../../../../../memory/bounded-resident-cache.js';
import type { EvidenceRecordLocation } from '../../../../../source-evidence/indexed-evidence/types.js';
import type { EvidenceEntry } from '../../../../../source-evidence/indexed-evidence/stream-record.js';

const CACHE_BYTES = 2 * 1024 * 1024;
export interface CachedSourceRecord {
  readonly location: Readonly<EvidenceRecordLocation>;
  readonly entries: readonly EvidenceEntry[];
}
export interface RecordCacheCandidate {
  readonly location: EvidenceRecordLocation;
  readonly entries: EvidenceEntry[];
  readonly bytes: number;
  cancelled?: boolean;
}
export function copyRecordEntry(entry: EvidenceEntry): EvidenceEntry {
  return {
    key: entry.key,
    value: entry.value !== null && typeof entry.value === 'object' ? { ref: entry.value.ref } : entry.value,
  };
}

export class SourceRecordRetrievalCache {
  private evictions = 0;
  private admissions = 0;
  private activeReads = 0;
  private pendingBytes = 0;
  private readonly pending = new Set<RecordCacheCandidate>();
  private readonly data = new BoundedResidentCache<CachedSourceRecord>({
    maxBytes: CACHE_BYTES,
    maxEntries: 4096,
    idleMs: 60000,
    onEvict: () => this.evictions++,
  });
  private readonly frequency = new BoundedResidentCache<number>({
    maxBytes: CACHE_BYTES,
    maxEntries: 8192,
    idleMs: 60000,
  });
  get(id: string): CachedSourceRecord | undefined {
    return this.data.get(id);
  }
  candidate(id: string, location: EvidenceRecordLocation): RecordCacheCandidate | undefined {
    const bytes = 512 + location.bytes * 8 + location.count * 256;
    if (
      (this.frequency.get(id) ?? 0) < 4 ||
      this.activeReads ||
      location.bytes > 64 * 1024 ||
      bytes > CACHE_BYTES - this.pendingBytes
    )
      return undefined;
    this.pendingBytes += bytes;
    const candidate = { location, entries: [], bytes };
    this.pending.add(candidate);
    return candidate;
  }
  complete(id: string, candidate?: RecordCacheCandidate): boolean {
    this.frequency.set(id, Math.min(5, (this.frequency.get(id) ?? 0) + 1), 256);
    if (!candidate || candidate.cancelled || this.activeReads) return false;
    const value = Object.freeze({
      location: Object.freeze({ ...candidate.location }),
      entries: Object.freeze(candidate.entries),
    });
    this.data.set(id, value, candidate.bytes);
    if (this.data.get(id) !== value) return false;
    this.admissions++;
    return true;
  }
  capture(candidate: RecordCacheCandidate, entry: EvidenceEntry): void {
    if (candidate.cancelled) return;
    const copy = copyRecordEntry(entry);
    if (copy.value !== null && typeof copy.value === 'object') Object.freeze(copy.value);
    candidate.entries.push(Object.freeze(copy));
  }
  release(candidate?: RecordCacheCandidate): void {
    if (candidate && this.pending.delete(candidate)) this.pendingBytes -= candidate.bytes;
  }
  pin(): () => void {
    this.activeReads++;
    return () => {
      this.activeReads--;
    };
  }
  stats() {
    return {
      bytes: this.data.stats().bytes,
      frequencyBytes: this.frequency.stats().bytes,
      pendingBytes: this.pendingBytes,
      admissions: this.admissions,
      evictions: this.evictions,
    };
  }
  abortPending(): void {
    for (const candidate of this.pending) {
      candidate.cancelled = true;
      if (!Object.isFrozen(candidate.entries)) candidate.entries.length = 0;
    }
    this.pending.clear();
    this.pendingBytes = 0;
  }
  clear(): void {
    this.abortPending();
    this.data.clear();
    this.frequency.clear();
  }
}
