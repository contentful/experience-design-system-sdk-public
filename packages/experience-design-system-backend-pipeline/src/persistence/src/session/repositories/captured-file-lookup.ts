import { canonicalSourceFactPath } from '../../../../steps/extraction/src/candidates/bind-source-candidates.js';
import type { SourceFactLocation } from '../../../../steps/extraction/src/candidates/types.js';
import type { SourceCapture } from '../../../../steps/extraction/source-evidence/types.js';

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

function indexLines(text: string): number[] {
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

type CapturedLocationFile = Pick<SourceCapture['files'][number], 'fileId' | 'textHash'> & {
  captured: { kind: 'full'; text: string } | { kind: 'excerpts' | 'unavailable' };
};

function mapCapturedFileLocation(
  location: SourceFactLocation,
  file: CapturedLocationFile | undefined,
  getLines: (text: string) => number[] = indexLines,
): SourceFactLocation {
  let binding: SourceFactLocation['binding'] = 'unavailable';
  if (file?.captured.kind === 'full' && file.textHash && location.textHash) {
    const text = file.captured.text;
    const start = location.startOffset;
    const end = location.endOffset;
    const starts = getLines(text);
    const range =
      start != null &&
      end != null &&
      start >= 0 &&
      end >= start &&
      end <= text.length &&
      location.startLine === lineAtSourceOffset(starts, start) &&
      location.endLine === lineAtSourceOffset(starts, end);
    binding = file.textHash !== location.textHash ? 'changed' : range ? 'verified' : 'unavailable';
  }
  return { ...location, fileId: file?.fileId ?? null, binding };
}

export function bindCapturedFileLocation(
  location: SourceFactLocation,
  file: CapturedLocationFile | undefined,
): SourceFactLocation {
  return mapCapturedFileLocation(location, file);
}

export function createCapturedLocationBinder(
  files: SourceCapture['files'] | CapturedLocationBinder,
): CapturedLocationBinder {
  if (typeof files === 'function') return files;
  const findFile = createCapturedFileLookup(files);
  const lines = new Map<SourceCapture['files'][number], number[]>();
  return (location) => {
    const file = findFile(location.canonicalPath);
    return mapCapturedFileLocation(location, file, (text) => {
      let starts = lines.get(file!);
      if (!starts) {
        starts = indexLines(text);
        lines.set(file!, starts);
      }
      return starts;
    });
  };
}
