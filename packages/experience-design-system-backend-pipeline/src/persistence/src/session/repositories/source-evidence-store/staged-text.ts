import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, statSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import type { EvidenceRecordIndex } from '../../../../../source-evidence/indexed-evidence/record-index.js';
import { streamEvidenceEntries } from '../../../../../source-evidence/indexed-evidence/stream-record.js';
import type { EvidenceValue } from '../../../../../source-evidence/indexed-evidence/types.js';
import {
  SOURCE_PAGE_BYTES,
  SOURCE_UNIT_BYTES,
  type StagedTextHandle,
  type StagedTextLease,
  type StagedTextPage,
} from './types.js';

export class StagedTextDigest {
  private readonly hash = createHash('sha256');
  private pending = '';
  private codeUnits = 0;
  private utf8Bytes = 0;
  update(chunk: string): void {
    this.codeUnits += chunk.length;
    if (!Number.isSafeInteger(this.codeUnits)) throw new Error('Staged text exceeds supported code-unit count');
    const text = this.pending + chunk;
    const last = text.charCodeAt(text.length - 1);
    this.pending = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : '';
    this.append(this.pending ? text.slice(0, -1) : text);
  }
  private append(text: string): void {
    this.utf8Bytes += Buffer.byteLength(text);
    if (!Number.isSafeInteger(this.utf8Bytes)) throw new Error('Staged text exceeds supported byte count');
    this.hash.update(text);
  }
  finish(): Pick<StagedTextHandle, 'codeUnits' | 'utf8Bytes' | 'textHash'> {
    this.append(this.pending);
    return { codeUnits: this.codeUnits, utf8Bytes: this.utf8Bytes, textHash: this.hash.digest('hex') };
  }
}

export class UnpublishedTextLease implements StagedTextLease {
  private readonly path: string;
  private readonly fd: number;
  private closed = false;
  constructor(
    directory: string,
    private readonly index: EvidenceRecordIndex,
    private readonly handle: StagedTextHandle,
    private readonly value: EvidenceValue,
    private readonly assertOwned: () => EvidenceValue,
    private readonly release: () => void,
    private readonly signal?: AbortSignal,
  ) {
    this.path = join(directory, 'records.jsonl');
    this.fd = openSync(this.path, 'r');
  }
  private assertOpen(): void {
    if (this.closed) throw new Error('Staged text lease is closed');
    try {
      if (JSON.stringify(this.assertOwned()) !== JSON.stringify(this.value)) throw new Error('Changed staged text');
      this.signal?.throwIfAborted();
    } catch (error) {
      this.close();
      throw error;
    }
  }
  private physicalIdentity(): string {
    const identity = (stat: BigIntStats) =>
      [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
    const fd = identity(fstatSync(this.fd, { bigint: true }));
    const path = identity(statSync(this.path, { bigint: true }));
    if (fd !== path) throw new Error('Changed staged text physical identity');
    return fd;
  }
  private *chunks(): Generator<string> {
    if (typeof this.value === 'string') {
      yield this.value;
      return;
    }
    if (!this.value || typeof this.value !== 'object') throw new Error('Invalid staged text value');
    const location = this.index.get(this.value.ref);
    if (!location || location.kind !== 'text') throw new Error('Invalid staged text record');
    let count = 0;
    for (const entry of streamEvidenceEntries(this.fd, this.value.ref, location, this.signal)) {
      if (typeof entry.value !== 'string' || entry.value.length > 8192) throw new Error('Changed staged text chunk');
      count++;
      yield entry.value;
    }
    if (count !== location.count) throw new Error('Changed staged text chunk count');
  }
  private read<T>(consume: (text: string) => void, result: () => T): T {
    this.assertOpen();
    try {
      const before = this.physicalIdentity(),
        digest = new StagedTextDigest();
      for (const text of this.chunks()) {
        digest.update(text);
        consume(text);
      }
      const proof = digest.finish();
      if (
        proof.codeUnits !== this.handle.codeUnits ||
        proof.utf8Bytes !== this.handle.utf8Bytes ||
        proof.textHash !== this.handle.textHash
      )
        throw new Error('Changed staged text identity');
      this.assertOpen();
      if (this.physicalIdentity() !== before) throw new Error('Changed staged text physical identity');
      return result();
    } catch (error) {
      this.close();
      throw error;
    }
  }
  page(offset = 0, limit = 20): StagedTextPage {
    this.assertOpen();
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('Invalid staged text page bounds');
    const entries: StagedTextPage['entries'] = [];
    let total = 0,
      bytes = 0,
      units = 0,
      line = this.handle.startLine,
      full = false;
    return this.read(
      (text) => {
        const startLine = line;
        for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
        const entry = {
          text,
          startLine,
          endLine: line,
          codeUnitOffset: this.handle.codeUnitOffset === null ? null : this.handle.codeUnitOffset + units,
        };
        const ordinal = total++,
          size = Buffer.byteLength(JSON.stringify(entry));
        if (ordinal >= offset && entries.length < limit && !full) {
          if (size > SOURCE_PAGE_BYTES - 4096) throw new Error('Staged text chunk exceeds page budget');
          if (bytes + size > SOURCE_PAGE_BYTES - 4096) full = true;
          else {
            entries.push(entry);
            bytes += size;
          }
        }
        units += text.length;
      },
      () => ({ entries, offset, total, nextOffset: offset + entries.length < total ? offset + entries.length : null }),
    );
  }
  readAll(maximumBytes: number): string {
    this.assertOpen();
    if (
      !Number.isSafeInteger(maximumBytes) ||
      maximumBytes < 1 ||
      maximumBytes > SOURCE_UNIT_BYTES ||
      this.handle.utf8Bytes > maximumBytes
    )
      throw new Error('Staged text requires an explicit admitted full-file budget');
    let text = '';
    return this.read(
      (chunk) => {
        text += chunk;
      },
      () => text,
    );
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      closeSync(this.fd);
    } finally {
      this.release();
    }
  }
}
