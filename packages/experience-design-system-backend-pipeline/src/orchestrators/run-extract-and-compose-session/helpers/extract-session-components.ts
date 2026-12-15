import type { extractComponents } from '../../../steps/extraction/src/controller/extract-components-endpoint.js';
import type { ExtractAndComposeProgress } from '../types.js';
import { runSourceAnalysis } from '../../../source-analysis/run.js';
import { throwIfAborted } from '../../../helpers/abort.js';

type Extraction = Awaited<ReturnType<typeof extractComponents>>;

export interface ExtractSessionComponentsRequest {
  signal?: AbortSignal;
  execute?: import('../run-extract-and-compose-session-core.js').ExtractionExecution['run'];
  sourceFiles: string[];
  evidenceFilePaths?: readonly string[];
  projectPath: string;
  resolveUnreachable: 'auto' | 'always' | 'never';
  onProgress?: (event: ExtractAndComposeProgress) => void;
}

export async function extractSessionComponents({
  signal,
  execute = runSourceAnalysis,
  sourceFiles,
  evidenceFilePaths,
  projectPath,
  resolveUnreachable,
  onProgress,
}: ExtractSessionComponentsRequest): Promise<Extraction> {
  throwIfAborted(signal);
  onProgress?.({
    kind: 'extract',
    done: 0,
    total: sourceFiles.length,
    componentsSoFar: 0,
    activity: 'Starting source analysis worker…',
  });
  const extraction = await execute(
    'extract',
    {
      filePaths: sourceFiles,
      projectRoot: projectPath,
      opts: { resolveUnreachable, evidenceFilePaths },
    },
    {
      signal,
      onActivity: (activity) =>
        onProgress?.({ kind: 'extract', done: 0, total: sourceFiles.length, componentsSoFar: 0, activity }),
      onProgress: ({ filesProcessed, componentsFound, activity }) => {
        onProgress?.({
          kind: 'extract',
          done: filesProcessed,
          total: sourceFiles.length,
          componentsSoFar: componentsFound,
          ...(activity ? { activity } : {}),
        });
      },
    },
  );
  onProgress?.({
    kind: 'extract',
    done: sourceFiles.length,
    total: sourceFiles.length,
    componentsSoFar: extraction.components.length,
    activity: 'Component definitions extracted',
  });
  return extraction;
}
