import { profileImportSync } from '../../../../../../profiling/import-profile.js';
import type { SourceFile } from 'ts-morph';
import { canonicalSourceFactPath } from '../../../candidates/bind-source-candidates.js';
import { basename, resolve } from 'node:path';
import type { ExtractionExclusion, ExtractorProgress } from '../../../types/component.js';
import type { ExtractionDiagnostics } from '../../../candidates/types.js';
import type { ExtractorOptions } from '../../../types/options.js';
import type ts from 'typescript';
import type { ComponentFacts } from '../../../types/component-facts.js';
import { collectStoryEvidence, type StoryEvidenceOwner } from '../../../component-facts/collect-story-evidence.js';
import {
  createCompilerContexts,
  createCompilerSourceCollector,
  type CompilerContextConsumer,
  type CompilerContextResult,
  type CompilerPassOutput,
  type CompilerLoadedSource,
  type CompilerProjectContext,
} from '../../../compiler/context.js';

export {
  kebabToPascal,
  extractAllowedValues,
  isIntrinsicJsxElement,
  getJsxTagNameNode,
  getNodeDefinitions,
  getTypeTargetDeclarations,
  getValueTargetDeclarations,
  getTypeReferenceName,
} from './tsx-node-utils.js';

export { getRenderableExports } from './tsx-renderable-exports.js';

export function getTsxExtractionContext(
  filePaths: string[],
  componentFilePattern: RegExp,
  options: ExtractorOptions = {},
): CompilerContextResult {
  return createCompilerContexts(filePaths, componentFilePattern, options);
}

export interface TsxCompilerPass<T> {
  consume: CompilerContextConsumer;
  finish(compiler: CompilerPassOutput): {
    components: T[];
    warnings: string[];
    exclusions: ExtractionExclusion[];
    compilerSources: CompilerLoadedSource[];
    extractionDiagnostics: CompilerContextResult['diagnostics'];
    sourceInventory: CompilerContextResult['sourceInventory'];
  };
}

export function createTsxCompilerPass<T>(
  filePaths: string[],
  extract: (sourceFile: SourceFile, exclusions: ExtractionExclusion[], diagnostics: ExtractionDiagnostics) => T[],
  options: ExtractorOptions = {},
  onProgress?: (progress: ExtractorProgress) => void,
  finishContext?: (components: T[], context: CompilerProjectContext) => void,
): TsxCompilerPass<T> {
  onProgress?.({
    filesProcessed: 0,
    componentsFound: 0,
    activity: 'Preparing compiler configuration and dependencies…',
  });
  const components: T[] = [];
  const warnings: string[] = [];
  const exclusions: ExtractionExclusion[] = [];
  let filesProcessed = 0;

  let sources: ReturnType<typeof createCompilerSourceCollector> | undefined;
  const storyOwners = new Map<CompilerProjectContext['project'], StoryEvidenceOwner[]>();
  const consume: CompilerContextConsumer = (context, diagnostics, inventory) => {
    sources ??= createCompilerSourceCollector(inventory);
    for (const filePath of context.componentFiles) {
      if (options.signal?.aborted) {
        diagnostics.coverage = 'partial';
        diagnostics.modules.push({
          specifier: 'compiler-analysis',
          fromPath: filePath,
          outcome: 'unavailable',
          reason: 'compiler-analysis-cancelled',
        });
        continue;
      }
      onProgress?.({
        filesProcessed,
        componentsFound: components.length,
        activity: `Inspecting ${basename(filePath)}…`,
      });
      try {
        const sourceFile = context.project.getSourceFile(filePath);
        if (!sourceFile) continue;
        const parseDiagnostics = (sourceFile.compilerNode as unknown as { parseDiagnostics?: readonly unknown[] })
          .parseDiagnostics;
        if (parseDiagnostics?.length) {
          diagnostics.coverage = 'partial';
          diagnostics.modules.push({
            specifier: 'compiler-analysis',
            fromPath: filePath,
            outcome: 'unavailable',
            reason: 'compiler-source-parse-failed',
          });
          warnings.push(`Failed to parse source ${filePath}`);
          continue;
        }
        const extracted = profileImportSync(
          'compiler.file.extract',
          () =>
            context.project.forgetNodesCreatedInBlock(() => {
              const found = extract(sourceFile, exclusions, diagnostics);
              if (finishContext) profileImportSync('compiler.context.finish', () => finishContext(found, context));
              return found;
            }),
          { component: basename(filePath), fileCount: 1 },
        );
        const declaredPath = filePaths.find((path) => canonicalSourceFactPath(path) === sourceFile.getFilePath());
        if (declaredPath)
          for (const component of extracted) {
            if (component && typeof component === 'object') {
              const value = component as Record<string, unknown>;
              for (const field of ['source', 'sourcePath'])
                if (value[field] === sourceFile.getFilePath()) value[field] = resolve(declaredPath);
            }
          }
        const owners = storyOwners.get(context.project) ?? [];
        for (const component of extracted as Array<T & { componentFacts?: ComponentFacts; _storyOwners?: ts.Node[] }>) {
          if (component._storyOwners && component.componentFacts)
            owners.push({ facts: component.componentFacts, owners: component._storyOwners });
          delete component._storyOwners;
        }
        storyOwners.set(context.project, owners);
        components.push(...extracted);
      } catch (e) {
        diagnostics.coverage = 'partial';
        diagnostics.modules.push({
          specifier: 'compiler-analysis',
          fromPath: filePath,
          outcome: 'unavailable',
          reason: 'compiler-source-reader-throw',
        });
        warnings.push(`Failed to extract from ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        onProgress?.({
          filesProcessed: ++filesProcessed,
          componentsFound: components.length,
          activity: `Inspected ${basename(filePath)}`,
        });
      }
    }
    profileImportSync('compiler.sources.collect', () => sources!.add(context));
    const stories = context.stories;
    if (stories) {
      const owners = storyOwners.get(context.project) ?? [];
      storyOwners.delete(context.project);
      profileImportSync('compiler.stories.collect', () =>
        stories.isolate(() =>
          collectStoryEvidence(context.project, stories.files, owners, diagnostics, options.signal),
        ),
      );
    }
  };

  return {
    consume,
    finish: (compiler) => {
      storyOwners.clear();
      return {
        components,
        warnings,
        exclusions,
        compilerSources: sources?.sources() ?? [],
        extractionDiagnostics: compiler.diagnostics,
        sourceInventory: compiler.sourceInventory,
      };
    },
  };
}
