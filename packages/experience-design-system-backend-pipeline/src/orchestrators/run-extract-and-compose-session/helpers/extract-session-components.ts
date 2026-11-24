import { extractComponents } from '../../../steps/extraction/src/controller/extract-components-endpoint.js';
import type { ExtractAndComposeProgress } from '../types.js';

type Extraction = Awaited<ReturnType<typeof extractComponents>>;

export interface ExtractSessionComponentsRequest {
  sourceFiles: string[];
  projectPath: string;
  resolveUnreachable: 'auto' | 'always' | 'never';
  onProgress?: (event: ExtractAndComposeProgress) => void;
}

export async function extractSessionComponents({
  sourceFiles,
  projectPath,
  resolveUnreachable,
  onProgress,
}: ExtractSessionComponentsRequest): Promise<Extraction> {
  return extractComponents({
    filePaths: sourceFiles,
    projectRoot: projectPath,
    opts: { resolveUnreachable },
    onProgress: ({ filesProcessed, componentsFound }) => {
      onProgress?.({
        kind: 'extract',
        done: filesProcessed,
        total: sourceFiles.length,
        componentsSoFar: componentsFound,
      });
    },
  });
}
