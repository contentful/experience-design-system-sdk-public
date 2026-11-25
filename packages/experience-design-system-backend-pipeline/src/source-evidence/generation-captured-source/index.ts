import type { CapturedSourceReader } from '../../persistence/src/session/repositories/source-evidence-store/reader.js';
import type { CapturedFileHandle } from '../../persistence/src/session/repositories/source-evidence-store/types.js';

type SourceAuthority = Pick<
  CapturedSourceReader,
  | 'handle'
  | 'assertCurrent'
  | 'ownerFile'
  | 'selectedFiles'
  | 'pageFiles'
  | 'readFileChunks'
  | 'firstFileByPath'
  | 'firstFileByExactAlias'
  | 'bindLocation'
  | 'candidateDigest'
  | 'readBoundedRecord'
  | 'drain'
>;

export interface CapturedGenerationWindow {
  ranges: Array<{ rangeOrdinal: number; startLine: number; endLine: number; text: string }>;
  gaps: Array<{ startLine: number; endLine: number }>;
}

function nextCursor(offset: number, next: number | null): number | null {
  if (next !== null && (!Number.isSafeInteger(next) || next <= offset))
    throw new Error('Captured source page cursor did not advance');
  return next;
}

export class GenerationCapturedSource {
  private closed = false;
  private draining: Promise<void> | undefined;
  private readonly windowBytes: number;

  constructor(
    private readonly authority: SourceAuthority,
    private readonly options: { windowBytes?: number; signal?: AbortSignal } = {},
  ) {
    this.windowBytes = options.windowBytes ?? 64 * 1024;
    if (!Number.isSafeInteger(this.windowBytes) || this.windowBytes < 1 || this.windowBytes > 64 * 1024)
      throw new Error('Invalid captured generation window budget');
  }

  private assertCurrent(): void {
    if (this.closed) throw new Error('Captured generation source is closed');
    this.options.signal?.throwIfAborted();
    this.authority.assertCurrent();
  }

  get handle(): SourceAuthority['handle'] {
    this.assertCurrent();
    return this.authority.handle;
  }

  *files(ownerId: string): Generator<CapturedFileHandle> {
    let offset: number | null = 0;
    while (offset !== null) {
      this.assertCurrent();
      const page = this.authority.selectedFiles([ownerId], offset, 20);
      for (const file of page.entries) {
        this.assertCurrent();
        yield file;
      }
      offset = nextCursor(offset, page.nextOffset);
    }
  }

  definition(ownerId: string, sourcePath?: string): CapturedFileHandle | undefined {
    this.assertCurrent();
    return this.authority.ownerFile(ownerId, sourcePath);
  }

  byPath(path: string): CapturedFileHandle | undefined {
    this.assertCurrent();
    return this.authority.firstFileByPath(path);
  }

  exactAlias(path: string, field: 'canonicalPath' | 'displayPath' = 'canonicalPath'): CapturedFileHandle | undefined {
    this.assertCurrent();
    return this.authority.firstFileByExactAlias(path, field);
  }

  bindLocation(location: Parameters<SourceAuthority['bindLocation']>[0]) {
    this.assertCurrent();
    return this.authority.bindLocation(location);
  }

  candidateDigest(ownerId: string): string | undefined {
    this.assertCurrent();
    return this.authority.candidateDigest(ownerId);
  }

  replayFile(
    canonicalPath: string | null,
    maximumEncodedBytes: number,
  ): { canonicalPath: string; textHash: string | null; content: string; partial: false } | undefined {
    this.assertCurrent();
    if (!canonicalPath) return undefined;
    let match: CapturedFileHandle | undefined;
    let offset: number | null = 0;
    while (offset !== null) {
      this.assertCurrent();
      const page = this.authority.pageFiles(offset, 20);
      for (const file of page.entries) {
        this.options.signal?.throwIfAborted();
        if (file.canonicalPath !== canonicalPath) continue;
        if (match) return undefined;
        match = file;
      }
      offset = nextCursor(offset, page.nextOffset);
    }
    if (!match || match.kind !== 'full') return undefined;
    return {
      canonicalPath: match.canonicalPath,
      textHash: match.textHash,
      content: this.fullFile(match, maximumEncodedBytes),
      partial: false,
    };
  }

  window(file: CapturedFileHandle, startLine: number, endLine: number): CapturedGenerationWindow {
    this.assertCurrent();
    if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine)
      throw new Error('Invalid captured generation line window');
    const ranges: CapturedGenerationWindow['ranges'] = [];
    let bytes = 0;
    let offset: number | null = 0;
    while (offset !== null) {
      this.assertCurrent();
      const page = this.authority.readFileChunks(file, offset, 20);
      for (const chunk of page.entries) {
        this.options.signal?.throwIfAborted();
        if (chunk.endLine < startLine || chunk.startLine > endLine) continue;
        let line = chunk.startLine;
        let selected = '';
        for (const character of chunk.text) {
          if (character === '\n') {
            if (line >= startLine && line < endLine) selected += character;
            line++;
          } else if (line >= startLine && line <= endLine) selected += character;
        }
        const first = Math.max(startLine, chunk.startLine);
        const last = Math.min(endLine, chunk.endLine);
        const previous = ranges.at(-1);
        if (previous?.rangeOrdinal === chunk.rangeOrdinal) {
          const previousBytes = Buffer.byteLength(previous.text);
          previous.endLine = Math.max(previous.endLine, last);
          previous.text += selected;
          bytes += Buffer.byteLength(previous.text) - previousBytes;
        } else {
          if (ranges.length >= 100) throw new Error('Captured generation window exceeds its range budget');
          ranges.push({ rangeOrdinal: chunk.rangeOrdinal, startLine: first, endLine: last, text: selected });
          bytes += Buffer.byteLength(selected);
        }
        if (bytes > this.windowBytes) throw new Error('Captured generation window exceeds its byte budget');
      }
      offset = nextCursor(offset, page.nextOffset);
    }
    const gaps: CapturedGenerationWindow['gaps'] = [];
    let covered = startLine;
    for (const range of [...ranges].sort((a, b) => a.startLine - b.startLine)) {
      if (range.startLine > covered) gaps.push({ startLine: covered, endLine: range.startLine - 1 });
      covered = Math.max(covered, range.endLine + 1);
    }
    if (covered <= endLine) gaps.push({ startLine: covered, endLine });
    this.assertCurrent();
    return { ranges, gaps };
  }

  fullFile(file: CapturedFileHandle, maximumEncodedBytes: number): string {
    this.assertCurrent();
    if (file.kind !== 'full') throw new Error('Full captured source is required for semantic replay');
    const value = this.authority.readBoundedRecord({ ref: file.recordId }, maximumEncodedBytes);
    if (!value || typeof value !== 'object') throw new Error('Invalid captured file unit');
    const record = value as { fileId?: unknown; captured?: { kind?: unknown; text?: unknown } };
    if (record.fileId !== file.fileId || record.captured?.kind !== 'full' || typeof record.captured.text !== 'string')
      throw new Error('Invalid captured full-file unit');
    this.authority.readFileChunks(file, 0, 1);
    this.assertCurrent();
    return record.captured.text;
  }

  drain(): Promise<void> {
    if (!this.draining) {
      this.closed = true;
      this.draining = Promise.resolve().then(() => this.authority.drain());
    }
    return this.draining;
  }
}
