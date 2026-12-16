import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CapturedSourceReader } from '../../persistence/src/session/repositories/source-evidence-store/reader.js';
import {
  assertRecordedCaptureActive,
  type RecordedCaptureResult,
} from '../../steps/extraction/source-evidence/capture-records.js';
import { catalogKey } from '../../persistence/src/session/repositories/source-evidence-store/catalog.js';
import {
  canonicalSourceFactPath,
  type CapturedSourceHashBinding,
} from '../../steps/extraction/src/candidates/bind-source-candidates.js';

type SourceAuthority = Pick<CapturedSourceReader, 'handle' | 'assertCurrent' | 'pageFiles'>;
export interface GenerationHashBindings {
  candidate: CapturedSourceHashBinding;
  closure: CapturedSourceHashBinding;
  compiler: CapturedSourceHashBinding;
  fileCount: number;
  close(): void;
}

interface ProducerHashBindings extends GenerationHashBindings {
  canonicalObservedPath(path: string): string;
  firstCapturedHash(path: string): string | null | undefined;
}

type HashFile = { canonicalPath: string; textHash: string | null };
const MEMO_ENTRIES = 65536;

function memoize<V>(
  assertCurrent: () => void,
  lookup: (key: string, path: string) => V,
): (key: string, path: string) => V {
  const values = new Map<string, V>();
  return (key, path) => {
    if (values.has(key)) {
      assertCurrent();
      return values.get(key)!;
    }
    const value = lookup(key, path);
    if (values.size < MEMO_ENTRIES) values.set(key, value);
    return value;
  };
}
type BindingOptions = { storageDirectory?: string; signal?: AbortSignal };

export function createGenerationHashBindings(
  authority: SourceAuthority,
  options: BindingOptions = {},
): GenerationHashBindings {
  options.signal?.throwIfAborted();
  authority.assertCurrent();
  const identity = JSON.stringify(authority.handle);
  const assertCurrent = () => {
    authority.assertCurrent();
    options.signal?.throwIfAborted();
    if (JSON.stringify(authority.handle) !== identity) throw new Error('Changed captured hash source identity');
  };
  const bindings = createHashBindings(
    {
      assertCurrent,
      *files() {
        let offset: number | null = 0,
          fileCount = 0,
          total: number | undefined;
        while (offset !== null) {
          assertCurrent();
          options.signal?.throwIfAborted();
          const page = authority.pageFiles(offset, 20);
          total ??= page.total;
          if (
            !Number.isSafeInteger(total) ||
            total < 0 ||
            page.total !== total ||
            page.offset !== offset ||
            page.entries.length > 20 ||
            Buffer.byteLength(JSON.stringify(page)) > 65536
          )
            throw new Error('Invalid captured hash metadata page');
          for (const file of page.entries) {
            assertCurrent();
            options.signal?.throwIfAborted();
            if (file.ordinal !== fileCount++) throw new Error('Incomplete captured hash metadata ordinals');
            yield file;
          }
          if (page.nextOffset !== null && (page.nextOffset !== fileCount || page.nextOffset <= offset))
            throw new Error('Captured hash metadata cursor did not advance');
          offset = page.nextOffset;
        }
        if (fileCount !== total) throw new Error('Incomplete captured hash metadata inventory');
      },
    },
    options,
  );
  return {
    candidate: bindings.candidate,
    closure: bindings.closure,
    compiler: bindings.compiler,
    fileCount: bindings.fileCount,
    close: bindings.close,
  };
}

export function createUnpublishedCaptureHashBindings(
  recorded: RecordedCaptureResult,
  options: BindingOptions = {},
): ProducerHashBindings {
  assertRecordedCaptureActive(recorded);
  return createHashBindings(
    {
      assertCurrent: () => assertRecordedCaptureActive(recorded),
      *files() {
        let count = 0;
        for (const file of recorded.evidence.files()) {
          assertRecordedCaptureActive(recorded);
          if (++count > recorded.fileCount) throw new Error('Incomplete captured hash metadata inventory');
          yield file;
        }
        if (count !== recorded.fileCount) throw new Error('Incomplete captured hash metadata inventory');
      },
    },
    options,
  );
}

function createHashBindings(
  authority: { assertCurrent(): void; files(): Iterable<HashFile> },
  options: { storageDirectory?: string; signal?: AbortSignal } = {},
): ProducerHashBindings {
  options.signal?.throwIfAborted();
  authority.assertCurrent();
  const directory = mkdtempSync(join(options.storageDirectory ?? tmpdir(), 'captured-hash-lookup-'));
  let db: DatabaseSync | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      db?.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  const assertCurrent = () => {
    if (closed) throw new Error('Captured hash lookup is closed');
    options.signal?.throwIfAborted();
    authority.assertCurrent();
    options.signal?.throwIfAborted();
  };
  try {
    db = new DatabaseSync(join(directory, 'bindings.sqlite'));
    db.exec(`PRAGMA cache_size=-512; PRAGMA temp_store=FILE;
      CREATE TABLE canonical_keys(path TEXT PRIMARY KEY, hash TEXT NOT NULL) STRICT;
      CREATE TABLE captured_first(path TEXT PRIMARY KEY, hash TEXT NOT NULL) STRICT;
      CREATE TABLE normalized_first(path TEXT PRIMARY KEY, hash TEXT NOT NULL) STRICT;
      CREATE TABLE normalized_last(path TEXT PRIMARY KEY, hash TEXT NOT NULL) STRICT;
      CREATE TABLE path_resolutions(path TEXT PRIMARY KEY, canonical_path TEXT NOT NULL) STRICT;`);
    const resolution = db.prepare('SELECT canonical_path FROM path_resolutions WHERE path=?');
    const saveResolution = db.prepare('INSERT INTO path_resolutions VALUES (?,?)');
    const resolveCachedPath = memoize(assertCurrent, (key: string, path: string): string => {
      assertCurrent();
      const row = resolution.get(key);
      if (row) {
        const saved = JSON.parse(String(row.canonical_path)) as string;
        assertCurrent();
        return saved;
      }
      const canonical = canonicalSourceFactPath(path);
      assertCurrent();
      saveResolution.run(key, catalogKey(canonical));
      assertCurrent();
      return canonical;
    });
    const canonicalPath = (path: string): string => {
      assertCurrent();
      const normalized = resolve(path);
      return resolveCachedPath('hash:' + catalogKey(normalized), normalized);
    };
    const canonicalObservedPath = (path: string): string => resolveCachedPath('observed:' + catalogKey(path), path);
    const canonical = db.prepare(
      'INSERT INTO canonical_keys VALUES (?,?) ON CONFLICT(path) DO UPDATE SET hash=excluded.hash',
    );
    const capturedFirst = db.prepare('INSERT OR IGNORE INTO captured_first VALUES (?,?)');
    const first = db.prepare('INSERT OR IGNORE INTO normalized_first VALUES (?,?)');
    const last = db.prepare(
      'INSERT INTO normalized_last VALUES (?,?) ON CONFLICT(path) DO UPDATE SET hash=excluded.hash',
    );
    let fileCount = 0;
    db.exec('BEGIN');
    for (const file of authority.files()) {
      assertCurrent();
      const hash = JSON.stringify(file.textHash);
      capturedFirst.run(catalogKey(file.canonicalPath), hash);
      canonical.run(catalogKey(canonicalPath(file.canonicalPath)), hash);
      const normalized = catalogKey(resolve(file.canonicalPath));
      first.run(normalized, hash);
      last.run(normalized, hash);
      fileCount++;
    }
    assertCurrent();
    db.exec('COMMIT');
    const capturedLookup = db.prepare('SELECT hash FROM captured_first WHERE path=?');
    const capturedHash = memoize(assertCurrent, (key): string | null | undefined => {
      assertCurrent();
      const row = capturedLookup.get(key);
      const value = row ? (JSON.parse(String(row.hash)) as string | null) : undefined;
      assertCurrent();
      return value;
    });
    const firstCapturedHash = (path: string): string | null | undefined => capturedHash(catalogKey(path), path);
    const canonicalLookup = db.prepare('SELECT hash FROM canonical_keys WHERE path=?');
    const firstLookup = db.prepare('SELECT hash FROM normalized_first WHERE path=?');
    const lastLookup = db.prepare('SELECT hash FROM normalized_last WHERE path=?');
    const binding = (fallback?: typeof firstLookup): CapturedSourceHashBinding => {
      const hash = memoize(assertCurrent, (key): string | null | undefined => {
        assertCurrent();
        const row = canonicalLookup.get(key) ?? fallback?.get(key);
        const value = row ? (JSON.parse(String(row.hash)) as string | null) : undefined;
        assertCurrent();
        return value;
      });
      return { canonicalPath, captured: { get: (path) => hash(catalogKey(path), path) } };
    };
    return {
      candidate: binding(lastLookup),
      closure: binding(firstLookup),
      compiler: binding(),
      fileCount,
      close,
      canonicalObservedPath,
      firstCapturedHash,
    };
  } catch (error) {
    close();
    throw error;
  }
}
