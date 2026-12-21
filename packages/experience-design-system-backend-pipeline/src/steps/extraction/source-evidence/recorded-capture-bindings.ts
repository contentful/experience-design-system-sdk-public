import {
  createUnpublishedCaptureHashBindings,
  type GenerationHashBindings,
} from '../../../source-evidence/generation-captured-source/hash-lookup.js';
import {
  bindMeasuredFileLocation,
  indexLines,
  type CapturedLocationBinder,
  type MeasuredCapturedText,
} from '../../../persistence/src/session/repositories/captured-file-lookup.js';
import { SOURCE_UNIT_BYTES } from '../../../persistence/src/session/repositories/source-evidence-store/types.js';
import { currentImportWorkTiming } from '../../../profiling/work-timing.js';
import { ImportMemoryCapacityError } from '../../../memory/evidence-memory-errors.js';
import { assertRecordedCaptureActive, type RecordedCaptureResult } from './capture-records.js';

export interface RecordedExtractionBindings extends GenerationHashBindings {
  bindLocation: CapturedLocationBinder;
}

export function createRecordedExtractionBindings(
  recorded: RecordedCaptureResult,
  options: { storageDirectory?: string; signal?: AbortSignal; maximumFileBytes?: number } = {},
): RecordedExtractionBindings {
  const maximumFileBytes = options.maximumFileBytes ?? SOURCE_UNIT_BYTES;
  if (!Number.isSafeInteger(maximumFileBytes) || maximumFileBytes <= 0 || maximumFileBytes > SOURCE_UNIT_BYTES)
    throw new RangeError('Invalid captured binding file admission');
  const hashes = createUnpublishedCaptureHashBindings(recorded, options);
  let closed = false;
  let current = false;
  const measured = new Map<string, MeasuredCapturedText>();
  const assertActive = () => {
    if (closed) throw new Error('Recorded capture bindings are closed');
    if (current) return;
    options.signal?.throwIfAborted();
    assertRecordedCaptureActive(recorded);
    options.signal?.throwIfAborted();
  };
  return {
    candidate: hashes.candidate,
    closure: hashes.closure,
    compiler: hashes.compiler,
    fileCount: hashes.fileCount,
    withinCurrent: (work) =>
      hashes.withinCurrent(() => {
        current = true;
        try {
          return work();
        } finally {
          current = false;
        }
      }),
    bindLocation(location) {
      assertActive();
      const work = currentImportWorkTiming();
      work?.count('lookupCount');
      const path = location.canonicalPath ? hashes.canonicalObservedPath(location.canonicalPath) : undefined;
      const admittedHash = path ? hashes.firstCapturedHash(path) : undefined;
      const file = admittedHash === undefined ? undefined : recorded.evidence.firstFileByCanonicalPath(path!);
      if (admittedHash !== undefined && (!file || file.canonicalPath !== path || file.textHash !== admittedHash))
        throw new Error('Changed admitted recorded capture file');
      assertActive();
      const captured = file?.captured;
      const result = bindMeasuredFileLocation(location, file, () => {
        if (captured?.kind !== 'full') throw new Error('Expected full recorded capture text');
        const key = JSON.stringify([path, captured.text.textId, captured.text.textHash]);
        let text = measured.get(key);
        if (text) work?.count('recordCacheHits');
        else {
          if (captured.text.utf8Bytes > maximumFileBytes)
            throw new ImportMemoryCapacityError(
              'measurement-limit',
              maximumFileBytes,
              process.memoryUsage.rss(),
              'Captured binding file exceeds its admitted byte budget.',
            );
          const lease = recorded.evidence.openText(captured.text);
          try {
            const content = lease.readAll(maximumFileBytes);
            text = { length: content.length, starts: indexLines(content) };
            work?.count('readCalls');
            work?.count('readBytes', captured.text.utf8Bytes);
          } finally {
            lease.close();
          }
          assertActive();
          measured.set(key, text);
        }
        return text;
      });
      assertActive();
      return result;
    },
    close() {
      closed = true;
      measured.clear();
      hashes.close();
    },
  };
}
