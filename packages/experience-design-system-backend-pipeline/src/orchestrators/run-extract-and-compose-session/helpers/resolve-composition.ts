import { collectManifestDocEdges } from '../../../steps/composition/src/helpers/edges/manifest-doc-evidence.js';
import { resolveMapping } from '../../../steps/composition/src/helpers/edges/resolve-mapping.js';
import { collectSourceCallSiteEvidence } from '../../../steps/composition/src/helpers/edges/source-call-site-evidence.js';
import type { ResolveCompositionServiceResult } from '../../../steps/composition/src/types/contract.js';
import type { EdgeConflict } from '../../../steps/composition/src/helpers/edges/merge-edges.js';
import type { RawComponentDefinition } from '../../../steps/extraction/src/types/component.js';
import type { ExtractAndComposeProgress } from '../types.js';
import { readCandidateFiles } from './read-candidate-files.js';

export interface ResolveCompositionRequest {
  components: RawComponentDefinition[];
  sourceFiles: string[];
  onProgress?: (event: ExtractAndComposeProgress) => void;
}

export interface ResolveCompositionResult extends ResolveCompositionServiceResult {
  components: RawComponentDefinition[];
  phase: 'done';
  conflicts: EdgeConflict[];
  warnings: string[];
}

export async function resolveComposition(request: ResolveCompositionRequest): Promise<ResolveCompositionResult> {
  const { components, sourceFiles, onProgress } = request;
  const warnings: string[] = [];

  onProgress?.({ kind: 'composition', phase: 'resolving' });

  const runtimeFiles = await readCandidateFiles(components, sourceFiles);
  const extraEdges = collectManifestDocEdges(runtimeFiles, components, new Set(components.map(({ name }) => name)));
  const sourceCallSites = collectSourceCallSiteEvidence(runtimeFiles, components);

  const result = await resolveMapping({
    components,
    ...(extraEdges.length > 0 ? { extraEdges } : {}),
    sourceCallSiteEvidence: sourceCallSites.accepted,
    sourceCallSiteRejections: sourceCallSites.rejected,
    sourceCallSiteCoverage: sourceCallSites.coverage,
  });

  onProgress?.({ kind: 'composition', phase: 'done' });

  for (const w of result.warnings) warnings.push(`composition — ${w}`);

  return {
    components: result.components,
    phase: 'done',
    conflicts: result.conflicts,
    warnings,
    sourceComposition: result.sourceComposition,
    sourceCallSiteEvidence: result.sourceCallSiteEvidence,
    sourceCallSiteRejections: result.sourceCallSiteRejections,
    sourceCallSiteCoverage: result.sourceCallSiteCoverage,
  };
}
