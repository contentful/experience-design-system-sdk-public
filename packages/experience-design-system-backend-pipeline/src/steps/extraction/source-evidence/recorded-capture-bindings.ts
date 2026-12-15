import {
  createUnpublishedCaptureHashBindings,
  type GenerationHashBindings,
} from '../../../source-evidence/generation-captured-source/hash-lookup.js';
import {
  bindCapturedFileLocation,
  type CapturedLocationBinder,
} from '../../../persistence/src/session/repositories/captured-file-lookup.js';
import {
  SOURCE_UNIT_BYTES,
  type StagedTextLease,
} from '../../../persistence/src/session/repositories/source-evidence-store/types.js';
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
  const assertActive = () => {
    if (closed) throw new Error('Recorded capture bindings are closed');
    options.signal?.throwIfAborted();
    assertRecordedCaptureActive(recorded);
    options.signal?.throwIfAborted();
  };
  return {
    candidate: hashes.candidate,
    closure: hashes.closure,
    compiler: hashes.compiler,
    fileCount: hashes.fileCount,
    bindLocation(location) {
      assertActive();
      const path = location.canonicalPath ? hashes.canonicalObservedPath(location.canonicalPath) : undefined;
      const admittedHash = path ? hashes.firstCapturedHash(path) : undefined;
      const file = admittedHash === undefined ? undefined : recorded.evidence.firstFileByCanonicalPath(path!);
      if (admittedHash !== undefined && (!file || file.canonicalPath !== path || file.textHash !== admittedHash))
        throw new Error('Changed admitted recorded capture file');
      assertActive();
      let lease: StagedTextLease | undefined;
      try {
        const captured = file?.captured;
        const admittedFile = file && {
          ...file,
          captured:
            captured?.kind === 'full'
              ? {
                  kind: 'full' as const,
                  get text() {
                    assertActive();
                    if (captured.text.utf8Bytes > maximumFileBytes)
                      throw new ImportMemoryCapacityError(
                        'measurement-limit',
                        maximumFileBytes,
                        process.memoryUsage.rss(),
                        'Captured binding file exceeds its admitted byte budget.',
                      );
                    lease = recorded.evidence.openText(captured.text);
                    const text = lease.readAll(maximumFileBytes);
                    assertActive();
                    return text;
                  },
                }
              : captured!,
        };
        const result = bindCapturedFileLocation(location, admittedFile);
        assertActive();
        return result;
      } finally {
        lease?.close();
      }
    },
    close() {
      closed = true;
      hashes.close();
    },
  };
}
