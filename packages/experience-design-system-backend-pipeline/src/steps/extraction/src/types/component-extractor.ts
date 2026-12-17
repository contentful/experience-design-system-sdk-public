import type { CompilerContextConsumer, CompilerPassOutput } from '../compiler/context.js';
import type { ComponentExtractionResult, ExtractorProgress } from './component.js';
import type { ExtractorOptions } from './options.js';

export interface ExtractorCompilerPass {
  consume: CompilerContextConsumer;
  finish(compiler: CompilerPassOutput): ComponentExtractionResult;
}

export interface ComponentExtractor {
  name: string;
  fileFilter: (filePath: string) => boolean;
  sourceGate?: RegExp;
  compilerPass?: {
    componentFilePattern: RegExp;
    create(
      filePaths: string[],
      onProgress?: (progress: ExtractorProgress) => void,
      options?: ExtractorOptions,
    ): ExtractorCompilerPass;
  };
  extract(
    filePaths: string[],
    onProgress?: (progress: ExtractorProgress) => void,
    options?: ExtractorOptions,
  ): Promise<ComponentExtractionResult>;
}
