import { resolve } from 'node:path';
import {
  assertRecordedCaptureActive,
  type RecordedCaptureResult,
} from '../../steps/extraction/source-evidence/capture-records.js';
import {
  canonicalSourceFactPath,
  type CapturedSourceHashBinding,
} from '../../steps/extraction/src/candidates/bind-source-candidates.js';

export interface GenerationHashBindings {
  candidate: CapturedSourceHashBinding;
  closure: CapturedSourceHashBinding;
  compiler: CapturedSourceHashBinding;
  fileCount: number;
  withinCurrent<T>(work: () => T): T;
  close(): void;
}

interface ProducerHashBindings extends GenerationHashBindings {
  canonicalObservedPath(path: string): string;
  firstCapturedHash(path: string): string | null | undefined;
}

type HashFile = { canonicalPath: string; textHash: string | null };
type BindingOptions = { signal?: AbortSignal };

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
  options: BindingOptions = {},
): ProducerHashBindings {
  options.signal?.throwIfAborted();
  authority.assertCurrent();
  let closed = false;
  let current = false;
  const assertCurrent = () => {
    if (closed) throw new Error('Captured hash lookup is closed');
    if (current) return;
    options.signal?.throwIfAborted();
    authority.assertCurrent();
    options.signal?.throwIfAborted();
  };
  const resolutions = new Map<string, string>();
  const resolveCachedPath = (key: string, path: string): string => {
    assertCurrent();
    let canonical = resolutions.get(key);
    if (canonical === undefined) {
      canonical = canonicalSourceFactPath(path);
      assertCurrent();
      resolutions.set(key, canonical);
    }
    return canonical;
  };
  const canonicalPath = (path: string): string => {
    assertCurrent();
    return resolveCachedPath('hash:' + path, resolve(path));
  };
  const canonicalObservedPath = (path: string): string => resolveCachedPath('observed:' + path, path);
  const canonicalKeys = new Map<string, string | null>();
  const capturedFirst = new Map<string, string | null>();
  const normalizedFirst = new Map<string, string | null>();
  const normalizedLast = new Map<string, string | null>();
  let fileCount = 0;
  for (const file of authority.files()) {
    assertCurrent();
    if (!capturedFirst.has(file.canonicalPath)) capturedFirst.set(file.canonicalPath, file.textHash);
    canonicalKeys.set(canonicalPath(file.canonicalPath), file.textHash);
    const normalized = resolve(file.canonicalPath);
    if (!normalizedFirst.has(normalized)) normalizedFirst.set(normalized, file.textHash);
    normalizedLast.set(normalized, file.textHash);
    fileCount++;
  }
  assertCurrent();
  const lookup = (
    map: ReadonlyMap<string, string | null>,
    path: string,
    fallback?: ReadonlyMap<string, string | null>,
  ) => {
    assertCurrent();
    return map.has(path) ? map.get(path) : fallback?.get(path);
  };
  const binding = (fallback?: ReadonlyMap<string, string | null>): CapturedSourceHashBinding => ({
    canonicalPath,
    captured: { get: (path) => lookup(canonicalKeys, path, fallback) },
  });
  const withinCurrent = <T>(work: () => T): T => {
    assertCurrent();
    current = true;
    let result: T;
    try {
      result = work();
    } finally {
      current = false;
    }
    assertCurrent();
    return result;
  };
  const close = () => {
    closed = true;
    resolutions.clear();
  };
  return {
    candidate: binding(normalizedLast),
    closure: binding(normalizedFirst),
    compiler: binding(),
    fileCount,
    withinCurrent,
    close,
    canonicalObservedPath,
    firstCapturedHash: (path) => lookup(capturedFirst, path),
  };
}
