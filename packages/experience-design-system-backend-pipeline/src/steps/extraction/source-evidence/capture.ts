import type { CaptureSourceEvidenceRequest, SourceCapture } from './types.js';
import { captureSourceEvidenceCore, type CaptureCoreStore, type CaptureMetadata } from './capture-core.js';
import { hashCaptureJson } from './json-fragments.js';
import { profileImportAsync } from '../../../profiling/import-profile.js';

export async function captureSourceEvidence(request: CaptureSourceEvidenceRequest): Promise<SourceCapture> {
  const store: CaptureCoreStore<SourceCapture> = {
    map: () => new Map(),
    list: () => [],
    orderedFiles: (files) => {
      const ordered = [...files.values()].sort((a, b) => a.displayPath.localeCompare(b.displayPath));
      return () => ordered;
    },
    complete: (metadata: CaptureMetadata, files) => {
      const payload = {
        ...metadata,
        files: [...files()],
        compilerContexts: [...metadata.compilerContexts],
        resolution: [...metadata.resolution],
        diagnostics: [...metadata.diagnostics],
      };
      const { files: sourceFiles, ...rest } = payload;
      const { inventory, schemaVersion, projectRoot, ...tail } = rest;
      const original = { inventory, schemaVersion, projectRoot, files: sourceFiles, ...tail };
      return { ...original, digest: hashCaptureJson(original) };
    },
  };
  return profileImportAsync('source.capture', () => captureSourceEvidenceCore(request, store), {
    workerRole: 'extraction',
    fileCount: request.filePaths.length,
    componentCount: request.components?.length ?? 0,
  });
}
