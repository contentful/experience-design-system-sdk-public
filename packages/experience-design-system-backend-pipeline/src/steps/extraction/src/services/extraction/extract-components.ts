import { profileImportSync } from '../../../../../profiling/import-profile.js';
import type { ComponentExtractionResult, ExtractorProgress } from '../../types/component.js';
import type { ExtractorOptions } from '../../types/options.js';
import { deduplicateComponents } from '../deduplication/deduplicate-components.js';
import { extractorRegistry, routeFilesToExtractors } from './helpers/register-extractors.js';
import { runExtractorBatches } from './helpers/run-extractor-batches.js';
import { collectSvelteKitRouteExclusions } from './helpers/collect-sveltekit-route-exclusions.js';
import { mergeExtractionDiagnostics } from '../../compiler/diagnostics.js';
import { aggregateExtractionSourceInventory } from '../../../source-evidence/extraction-inventory.js';
import { clearDeclarationSources } from '../../compiler/declaration-source-cache.js';

export async function extractComponents(
  filePaths: string[],
  onProgress?: (progress: ExtractorProgress) => void,
  opts?: ExtractorOptions,
): Promise<ComponentExtractionResult> {
  try {
    return await extractRoutedComponents(filePaths, onProgress, opts);
  } finally {
    clearDeclarationSources();
  }
}

async function extractRoutedComponents(
  filePaths: string[],
  onProgress?: (progress: ExtractorProgress) => void,
  opts?: ExtractorOptions,
): Promise<ComponentExtractionResult> {
  const routeExclusions = profileImportSync('extraction.routes', () => collectSvelteKitRouteExclusions(filePaths));
  const routedFiles = profileImportSync('extraction.framework-routing', () =>
    routeFilesToExtractors(filePaths, extractorRegistry),
  );
  const results = await runExtractorBatches(routedFiles, onProgress, opts);
  const deduplicated = profileImportSync('extraction.deduplicate', () => deduplicateComponents(results));
  const allExclusions = [...routeExclusions, ...(deduplicated.exclusions ?? [])];
  const extractionDiagnostics = profileImportSync('extraction.merge-diagnostics', () =>
    mergeExtractionDiagnostics(results.map((result) => result.extractionDiagnostics)),
  );
  return {
    components: deduplicated.components,
    warnings: deduplicated.warnings,
    ...(allExclusions.length > 0 ? { exclusions: allExclusions } : {}),
    ...(extractionDiagnostics ? { extractionDiagnostics } : {}),
    compilerSources: results.flatMap((result) => result.compilerSources ?? []),
    sourceInventory: profileImportSync('extraction.inventory', () =>
      aggregateExtractionSourceInventory(filePaths, results, opts),
    ),
  };
}
