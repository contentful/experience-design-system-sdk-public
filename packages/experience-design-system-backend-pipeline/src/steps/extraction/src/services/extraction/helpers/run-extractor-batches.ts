import { readFileSync } from 'node:fs';
import type { ComponentExtractionResult, ExtractorProgress } from '../../../types/component.js';
import type { ExtractorOptions } from '../../../types/options.js';
import type { ComponentExtractor, ExtractorCompilerPass } from '../../../types/component-extractor.js';
import { forEachCompilerContext } from '../../../compiler/context.js';
import type { ExtractorFileGroup } from './register-extractors.js';

function passesSourceGate(gate: RegExp | undefined, filePaths: readonly string[]): boolean {
  if (!gate) return true;
  return filePaths.some((filePath) => {
    try {
      return gate.test(readFileSync(filePath, 'utf8'));
    } catch {
      return true;
    }
  });
}

export async function runExtractorBatches(
  batches: readonly ExtractorFileGroup[],
  onProgress?: (progress: ExtractorProgress) => void,
  options?: ExtractorOptions,
): Promise<ComponentExtractionResult[]> {
  const perExtractorFiles = new Map<ComponentExtractor, number>();
  const perExtractorComponents = new Map<ComponentExtractor, number>();
  let totalFilesProcessed = 0;
  let totalComponentsFound = 0;
  const progressFor = (extractor: ComponentExtractor) => {
    perExtractorFiles.set(extractor, 0);
    perExtractorComponents.set(extractor, 0);
    return (progress: ExtractorProgress) => {
      const previousFiles = perExtractorFiles.get(extractor) ?? 0;
      const previousComponents = perExtractorComponents.get(extractor) ?? 0;
      totalFilesProcessed += progress.filesProcessed - previousFiles;
      totalComponentsFound += progress.componentsFound - previousComponents;
      perExtractorFiles.set(extractor, progress.filesProcessed);
      perExtractorComponents.set(extractor, progress.componentsFound);
      onProgress?.({
        ...(progress.activity ? { activity: progress.activity } : {}),
        filesProcessed: totalFilesProcessed,
        componentsFound: totalComponentsFound,
      });
    };
  };

  const runnable = batches.map(
    ({ extractor, filePaths }) => filePaths.length > 0 && passesSourceGate(extractor.sourceGate, filePaths),
  );
  const sharedPasses = new Map<
    string,
    { filePaths: string[]; pattern: RegExp; passes: Map<number, ExtractorCompilerPass> }
  >();
  batches.forEach(({ extractor, filePaths }, index) => {
    if (!runnable[index] || !extractor.compilerPass) return;
    const { componentFilePattern, create } = extractor.compilerPass;
    const key = `${componentFilePattern.source}\0${componentFilePattern.flags}\0${filePaths.join('\0')}`;
    const shared = sharedPasses.get(key) ?? { filePaths, pattern: componentFilePattern, passes: new Map() };
    shared.passes.set(index, create(filePaths, progressFor(extractor), options));
    sharedPasses.set(key, shared);
  });
  const sharedResults = new Map<number, ComponentExtractionResult>();
  for (const { filePaths, pattern, passes } of sharedPasses.values()) {
    const compiler = forEachCompilerContext(filePaths, pattern, options ?? {}, (context, diagnostics, inventory) => {
      const componentFiles = context.componentFiles;
      for (const pass of passes.values()) {
        context.componentFiles = [...componentFiles];
        pass.consume(context, diagnostics, inventory);
      }
    });
    for (const [index, pass] of passes) sharedResults.set(index, pass.finish(compiler));
  }

  return Promise.all(
    batches.map(async ({ extractor, filePaths }, index) => {
      if (!runnable[index]) return { components: [], warnings: [] };
      return sharedResults.get(index) ?? extractor.extract(filePaths, progressFor(extractor), options);
    }),
  );
}
