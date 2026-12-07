import type { CapturedReferenceStore } from './associate-references.js';
import type { CaptureMap } from './capture-core.js';
import type { CapturedSourceFile } from './types.js';

export function createRecordedReferenceStore(
  files: CaptureMap<CapturedSourceFile>,
  ordered: () => Iterable<CapturedSourceFile>,
  byId: CaptureMap<string>,
): CapturedReferenceStore {
  return {
    files: ordered,
    get: (path) => files.get(path),
    byId: (id) => {
      const path = byId.get(id);
      return path === undefined ? undefined : files.get(path);
    },
    save: (file) => {
      files.set(file.canonicalPath, file);
    },
  };
}
