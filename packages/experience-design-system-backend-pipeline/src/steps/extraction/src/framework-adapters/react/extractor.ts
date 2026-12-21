import { type SourceFile } from 'ts-morph';
import type { ComponentExtractionResult, ExtractorProgress } from '../../types/component.js';
import { createTsxCompilerPass } from '../shared/helpers/tsx-shared.js';
import { forEachCompilerContext, type CompilerPassOutput } from '../../compiler/context.js';
import type { ExtractorCompilerPass } from '../../types/component-extractor.js';
import { resolveReactAllowedComponents } from './helpers/extract-react-allowed-components.js';
import {
  applyReactStructuralSlotEvidence,
  synthesizeReactStructuralSlots,
} from './helpers/synthesize-react-structural-slots.js';
import { buildComponentLookupMaps } from '../shared/helpers/build-component-lookup-maps.js';
import { resolveReactPropForwarding } from './helpers/resolve-react-prop-forwarding.js';
import { extractFromReactSourceFile } from './helpers/extract-from-react-source-file.js';
import type { ExtractorOptions } from '../../types/options.js';

function isStencilFile(sourceFile: SourceFile): boolean {
  return sourceFile.getImportDeclarations().some((imp) => imp.getModuleSpecifierValue() === '@stencil/core');
}

function isNextJsComponent(filePath: string, exportedNames: string[]): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const isAppRouterFile = /\/app\/.*\/(page|layout)\.[jt]sx?$/.test(normalized);
  const hasNextExports = exportedNames.some((name) => name === 'generateMetadata' || name === 'generateStaticParams');
  return isAppRouterFile || hasNextExports;
}

export const REACT_COMPONENT_FILE_PATTERN = /\.[jt]sx$/;

export async function extractReactComponents(
  filePaths: string[],
  onProgress?: (progress: ExtractorProgress) => void,
  options: ExtractorOptions = {},
): Promise<ComponentExtractionResult> {
  const pass = createReactCompilerPass(filePaths, onProgress, options);
  return pass.finish(forEachCompilerContext(filePaths, REACT_COMPONENT_FILE_PATTERN, options, pass.consume));
}

export function createReactCompilerPass(
  filePaths: string[],
  onProgress?: (progress: ExtractorProgress) => void,
  options: ExtractorOptions = {},
): ExtractorCompilerPass {
  const tsxPass = createReactTsxPass(filePaths, onProgress, options);
  return {
    consume: tsxPass.consume,
    finish: (compiler) => finishReactComponents(tsxPass, compiler, filePaths, onProgress),
  };
}

function createReactTsxPass(
  filePaths: string[],
  onProgress: ((progress: ExtractorProgress) => void) | undefined,
  options: ExtractorOptions,
) {
  return createTsxCompilerPass(
    filePaths,
    (sourceFile, exclusions, diagnostics) => {
      if (isStencilFile(sourceFile)) return [];
      const fileExports = [...sourceFile.getExportedDeclarations().keys()];
      const isNext = isNextJsComponent(sourceFile.getFilePath(), fileExports);
      return extractFromReactSourceFile(sourceFile, isNext, exclusions, diagnostics, options.componentFactCollectors, {
        selectedSourcePaths: filePaths,
        repositoryRoot: options.projectRoot,
        limits: options.componentObservationLimits,
        signal: options.signal,
        closureMaxIterations: options.sourceClosureMaxIterations,
      });
    },
    options,
    onProgress,
    (components, context) => synthesizeReactStructuralSlots(components, context.project),
  );
}

function finishReactComponents(
  tsxPass: ReturnType<typeof createReactTsxPass>,
  compiler: CompilerPassOutput,
  filePaths: string[],
  onProgress?: (progress: ExtractorProgress) => void,
): ComponentExtractionResult {
  const { components, warnings, exclusions, compilerSources, extractionDiagnostics, sourceInventory } =
    tsxPass.finish(compiler);
  onProgress?.({
    filesProcessed: filePaths.length,
    componentsFound: components.length,
    activity: 'Resolving structural slots and property forwarding…',
  });
  const componentLookup = buildComponentLookupMaps(components);
  resolveReactAllowedComponents(components);
  applyReactStructuralSlotEvidence(components, componentLookup);
  resolveReactPropForwarding(components);
  onProgress?.({
    filesProcessed: filePaths.length,
    componentsFound: components.length,
    activity: 'Collecting compiler source and reference evidence…',
  });

  return {
    components: components.sort((a, b) => a.name.localeCompare(b.name)),
    warnings,
    exclusions,
    extractionDiagnostics,
    sourceInventory,
    compilerSources,
  };
}
