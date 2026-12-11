import { createHash } from 'node:crypto';
import type { EvidenceValue } from '../../../../source-evidence/indexed-evidence/types.js';
import type { CaptureMetadata } from '../capture-core.js';
import type { CapturedSourceFile } from '../types.js';
import type { CaptureRecordWorkingStore } from '../capture-record-store.js';
import { captureJsonFragments } from '../json-fragments.js';
import { encodeCaptureValue } from './encode-capture.js';

export interface UnpublishedCaptureRecords {
  readonly format: 'unpublished-capture-records';
  readonly capture: EvidenceValue;
  readonly captureId: string;
  readonly digest: string;
  readonly coverage: CaptureMetadata['coverage'];
  readonly extractionByteBinding: CaptureMetadata['extractionByteBinding'];
  readonly fileCount: number;
}

function* nativeTextFragments(store: CaptureRecordWorkingStore, owner: object): Generator<string> {
  const handle = store.textHandle(owner);
  if (!handle) throw new Error('Missing writer-owned captured text');
  const lease = store.writer.openStagedText(handle);
  let pending = '';
  yield '"';
  try {
    let offset: number | null = 0;
    while (offset !== null) {
      const page = lease.page(offset);
      for (const entry of page.entries) {
        const text = pending + entry.text,
          last = text.charCodeAt(text.length - 1);
        pending = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : '';
        const fragment = pending ? text.slice(0, -1) : text;
        yield JSON.stringify(fragment).slice(1, -1);
      }
      offset = page.nextOffset;
    }
    if (pending) yield JSON.stringify(pending).slice(1, -1);
  } finally {
    lease.close();
  }
  yield '"';
}
function* fileFragments(store: CaptureRecordWorkingStore, file: CapturedSourceFile): Generator<string> {
  function* record(value: object, textOwner?: object, excerpts = false): Generator<string> {
    yield '{';
    let first = true;
    for (const key of Object.keys(value)) {
      if (!(key === 'text' && textOwner) && (value as Record<string, unknown>)[key] === undefined) continue;
      if (!first) yield ',';
      first = false;
      yield JSON.stringify(key);
      yield ':';
      if (key === 'text' && textOwner) yield* nativeTextFragments(store, textOwner);
      else if (key === 'captured')
        yield* record(
          file.captured,
          file.captured.kind === 'full' ? file.captured : undefined,
          file.captured.kind === 'excerpts',
        );
      else if (key === 'ranges' && excerpts && file.captured.kind === 'excerpts') {
        yield '[';
        let firstRange = true;
        for (const range of file.captured.ranges) {
          if (!firstRange) yield ',';
          firstRange = false;
          yield* record(range, range);
        }
        yield ']';
      } else yield* captureJsonFragments((value as Record<string, unknown>)[key]);
    }
    yield '}';
  }
  yield* record(file);
}
function encodeFile(store: CaptureRecordWorkingStore, file: CapturedSourceFile): EvidenceValue {
  const writer = store.writer;
  const text = (owner: object) => {
    const handle = store.textHandle(owner);
    if (!handle) throw new Error('Missing writer-owned captured text');
    return writer.stagedTextValue(handle);
  };
  function encodedRecord(value: object, owner?: object, excerpts = false): EvidenceValue {
    function* entries() {
      for (const key of Object.keys(value)) {
        if (!(key === 'text' && owner) && (value as Record<string, unknown>)[key] === undefined) continue;
        let encoded: EvidenceValue;
        if (key === 'text' && owner) encoded = text(owner);
        else if (key === 'captured')
          encoded = encodedRecord(
            file.captured,
            file.captured.kind === 'full' ? file.captured : undefined,
            file.captured.kind === 'excerpts',
          );
        else if (key === 'ranges' && excerpts && file.captured.kind === 'excerpts') {
          const ranges = file.captured.ranges;
          encoded = writer.array(
            (function* () {
              for (const range of ranges) yield encodedRecord(range, range);
            })(),
          );
        } else encoded = encodeCaptureValue(writer, (value as Record<string, unknown>)[key]);
        yield { key, value: encoded };
      }
    }
    return writer.object(entries());
  }
  return encodedRecord(file);
}

export function encodeCapturedRecords(
  store: CaptureRecordWorkingStore,
  metadata: CaptureMetadata,
  files: () => Iterable<CapturedSourceFile>,
): UnpublishedCaptureRecords {
  const writer = store.writer,
    hash = createHash('sha256');
  let fileCount = 0;
  const fields: Array<{ key: string; value: EvidenceValue }> = [];
  hash.update('{');
  let first = true;
  function field(key: string, fragments: Iterable<string>, value: EvidenceValue): void {
    if (!first) hash.update(',');
    first = false;
    hash.update(JSON.stringify(key));
    hash.update(':');
    for (const fragment of fragments) hash.update(fragment);
    fields.push({ key, value });
  }
  function* values(iterable: Iterable<unknown>) {
    for (const value of iterable) yield encodeCaptureValue(writer, value);
  }
  function* arrayFragments(iterable: Iterable<unknown>) {
    yield '[';
    let firstValue = true;
    for (const value of iterable) {
      if (!firstValue) yield ',';
      firstValue = false;
      yield* captureJsonFragments(value);
    }
    yield ']';
  }
  for (const key of Object.keys(metadata)) {
    const value = metadata[key as keyof CaptureMetadata];
    if (value === undefined) continue;
    if (key === 'compilerContexts' || key === 'resolution' || key === 'diagnostics')
      field(key, arrayFragments(value as Iterable<unknown>), writer.array(values(value as Iterable<unknown>)));
    else field(key, captureJsonFragments(value), encodeCaptureValue(writer, value));
    if (key === 'projectRoot') {
      function* encodedFiles() {
        for (const file of files()) {
          fileCount++;
          yield encodeFile(store, file);
        }
      }
      function* fragments() {
        yield '[';
        let firstFile = true;
        for (const file of files()) {
          if (!firstFile) yield ',';
          firstFile = false;
          yield* fileFragments(store, file);
        }
        yield ']';
      }
      const originalFragments = fragments();
      if (!first) hash.update(',');
      first = false;
      hash.update('"files":');
      for (const fragment of originalFragments) hash.update(fragment);
      fields.push({ key: 'files', value: writer.array(encodedFiles()) });
    }
  }
  hash.update('}');
  const digest = hash.digest('hex');
  fields.push({ key: 'digest', value: digest });
  return {
    format: 'unpublished-capture-records',
    capture: writer.object(fields),
    captureId: metadata.captureId,
    digest,
    coverage: metadata.coverage,
    extractionByteBinding: metadata.extractionByteBinding,
    fileCount,
  };
}
