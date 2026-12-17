import { canonicalSourceFactPath } from '../../../../steps/extraction/src/candidates/bind-source-candidates.js';
import type { SourceCapture, SourceFactLocation } from '../../../../steps/extraction/index.js';

function createCapturedFileLookup(
  files: SourceCapture['files'],
): (path: string | null) => SourceCapture['files'][number] | undefined {
  const byPath = new Map<string, SourceCapture['files'][number]>();
  for (const file of files) if (!byPath.has(file.canonicalPath)) byPath.set(file.canonicalPath, file);
  const resolved = new Map<string, SourceCapture['files'][number] | undefined>();
  return (path) => {
    if (!path) return undefined;
    if (!resolved.has(path)) resolved.set(path, byPath.get(canonicalSourceFactPath(path)));
    return resolved.get(path);
  };
}

export function indexLines(text: string): number[] {
  const starts = [0];
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) starts.push(index + 1);
  return starts;
}

export function lineAtSourceOffset(starts: ArrayLike<number>, offset: number): number {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (starts[middle]! <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

export type CapturedLocationBinder = (location: SourceFactLocation) => SourceFactLocation;

export interface MeasuredCapturedText {
  length: number;
  starts: ArrayLike<number>;
}

type MeasuredLocationFile = Pick<SourceCapture['files'][number], 'fileId' | 'textHash'> & {
  captured: { kind: 'full' | 'excerpts' | 'unavailable' };
};

export function bindMeasuredFileLocation(
  location: SourceFactLocation,
  file: MeasuredLocationFile | undefined,
  measure: () => MeasuredCapturedText,
): SourceFactLocation {
  let binding: SourceFactLocation['binding'] = 'unavailable';
  if (file?.captured.kind === 'full' && file.textHash && location.textHash) {
    const text = measure();
    const start = location.startOffset;
    const end = location.endOffset;
    const range =
      start != null &&
      end != null &&
      start >= 0 &&
      end >= start &&
      end <= text.length &&
      location.startLine === lineAtSourceOffset(text.starts, start) &&
      location.endLine === lineAtSourceOffset(text.starts, end);
    binding = file.textHash !== location.textHash ? 'changed' : range ? 'verified' : 'unavailable';
  }
  return { ...location, fileId: file?.fileId ?? null, binding };
}

export function createCapturedLocationBinder(
  files: SourceCapture['files'] | CapturedLocationBinder,
): CapturedLocationBinder {
  if (typeof files === 'function') return files;
  const findFile = createCapturedFileLookup(files);
  const measured = new Map<SourceCapture['files'][number], MeasuredCapturedText>();
  return (location) => {
    const file = findFile(location.canonicalPath);
    return bindMeasuredFileLocation(location, file, () => {
      let text = measured.get(file!);
      if (!text) {
        const captured = file!.captured as { kind: 'full'; text: string };
        text = { length: captured.text.length, starts: indexLines(captured.text) };
        measured.set(file!, text);
      }
      return text;
    });
  };
}
