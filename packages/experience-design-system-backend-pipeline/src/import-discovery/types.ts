import type { FileCounts, CollectFilesFailure } from '../persistence/src/types/collect-files-result.js';

export interface ImportDiscoveryHandle {
  version: 1;
  discoveryId: string;
  sha256: string;
  fileCount: number;
}

export type ImportDiscoveryOutcome =
  | { ok: true; counts: FileCounts; warnings: string[]; discoveryHandle: ImportDiscoveryHandle }
  | { ok: false; failure: CollectFilesFailure };

export interface ImportDiscoveryInput {
  projectRoot: string;
}

export interface ResolvedImportDiscovery {
  filePaths: string[];
  evidenceFilePaths: string[];
}

export interface ImportDiscoveryTasks {
  discoverImportSource: {
    input: ImportDiscoveryInput & { discoveryId: string };
    output: ImportDiscoveryOutcome;
  };
  resolveImportDiscovery: {
    input: { handle: ImportDiscoveryHandle; projectRoot: string };
    output: ResolvedImportDiscovery;
  };
}
