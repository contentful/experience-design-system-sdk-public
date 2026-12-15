import type { CapturedSourceWriter } from '../../../persistence/src/session/repositories/source-evidence-store/writer.js';
import { profileImportAsync } from '../../../profiling/import-profile.js';
import { captureSourceEvidenceCore } from './capture-core.js';
import { CaptureRecordWorkingStore, type RecordedCapturedFile } from './capture-record-store.js';
import { encodeCapturedRecords, type UnpublishedCaptureRecords } from './captured-source-producer/encode-records.js';
import type {
  StagedTextHandle,
  StagedTextLease,
} from '../../../persistence/src/session/repositories/source-evidence-store/types.js';
import type { CaptureSourceEvidenceRequest } from './types.js';

export interface RecordedCaptureEvidence {
  files(): Iterable<RecordedCapturedFile>;
  firstFileByCanonicalPath(path: string): RecordedCapturedFile | undefined;
  openText(handle: StagedTextHandle): StagedTextLease;
}
export interface RecordedCaptureResult extends UnpublishedCaptureRecords {
  readonly evidence: RecordedCaptureEvidence;
}

const issuedCaptures = new WeakMap<RecordedCaptureResult, () => void>();
const currentWriterCaptures = new WeakMap<CapturedSourceWriter, RecordedCaptureResult>();

export function assertRecordedCaptureActive(recorded: RecordedCaptureResult): void {
  const assertActive = issuedCaptures.get(recorded);
  if (!assertActive) throw new Error('Foreign or unissued recorded capture');
  assertActive();
}

export async function captureSourceEvidenceRecords(
  writer: CapturedSourceWriter,
  request: CaptureSourceEvidenceRequest,
  options: { maximumCompilerFileBytes?: number } = {},
): Promise<RecordedCaptureResult> {
  try {
    currentWriterCaptures.delete(writer);
    const store = new CaptureRecordWorkingStore(writer, options.maximumCompilerFileBytes);
    const recorded = await profileImportAsync(
      'source.capture',
      () =>
        captureSourceEvidenceCore(request, {
          map: <V>(name: string) => store.map<V>(name),
          list: <V>(name: string) => store.list<V>(name),
          orderedFiles: (files) => store.orderedFiles(files),
          complete: (metadata, files) => ({
            ...encodeCapturedRecords(store, metadata, files),
            evidence: {
              files: function* () {
                for (const file of files()) yield store.recordedFile(file.canonicalPath)!;
              },
              firstFileByCanonicalPath: (path: string) => store.recordedFile(path),
              openText: (handle: StagedTextHandle) => writer.openStagedText(handle),
            },
          }),
        }),
      {
        workerRole: 'extraction',
        fileCount: request.filePaths.length,
        componentCount: request.components?.length ?? 0,
      },
    );
    const identity = { ...recorded },
      evidence = recorded.evidence;
    const methods = {
      files: evidence.files,
      firstFileByCanonicalPath: evidence.firstFileByCanonicalPath,
      openText: evidence.openText,
    };
    const captureReference = JSON.stringify(recorded.capture);
    currentWriterCaptures.set(writer, recorded);
    issuedCaptures.set(recorded, () => {
      if (currentWriterCaptures.get(writer) !== recorded) throw new Error('Stale replaced recorded capture');
      for (const key of Object.keys(identity) as Array<keyof RecordedCaptureResult>)
        if (recorded[key] !== identity[key]) throw new Error('Changed recorded capture identity');
      for (const key of Object.keys(methods) as Array<keyof RecordedCaptureEvidence>)
        if (evidence[key] !== methods[key]) throw new Error('Changed recorded capture evidence identity');
      if (JSON.stringify(recorded.capture) !== captureReference) throw new Error('Changed recorded capture identity');
      writer.stagedFile('');
    });
    return recorded;
  } catch (error) {
    writer.abort();
    throw error;
  }
}
