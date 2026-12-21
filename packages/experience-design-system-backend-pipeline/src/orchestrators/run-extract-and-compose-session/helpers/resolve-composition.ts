import { profileImportAsync } from '../../../profiling/import-profile.js';
import { resolveMapping } from '../../../steps/composition/src/helpers/edges/resolve-mapping.js';
import type { ResolveCompositionServiceResult } from '../../../steps/composition/src/types/contract.js';
import { readCompositionFiles } from './read-composition-files.js';
import type { EdgeConflict } from '../../../steps/composition/src/helpers/edges/merge-edges.js';
import type { RawComponentDefinition } from '../../../steps/extraction/src/types/component.js';
import type { ExtractAndComposeProgress } from '../types.js';
import { throwIfAborted } from '../../../helpers/abort.js';
import type { SourceCapture } from '../../../steps/extraction/index.js';
import { deriveComponentId } from '../../../persistence/src/session/helpers/components/derive-component-id.js';
import { runSourceAnalysis } from '../../../source-analysis/run.js';
import type { SourceCallSiteComponent } from '../../../steps/composition/src/helpers/edges/source-call-site-evidence.js';

export interface ResolveCompositionRequest {
  signal?: AbortSignal;
  execute?: import('../run-extract-and-compose-session-core.js').ExtractionExecution['run'];
  components: RawComponentDefinition[];
  sourceFiles: string[];
  sourceCapture?: SourceCapture;
  onProgress?: (event: ExtractAndComposeProgress) => void;
}

export interface ResolveCompositionResult extends ResolveCompositionServiceResult {
  /** Composition-enriched components (same input shape, mutated edges). */
  components: RawComponentDefinition[];
  phase: 'done';
  /** Composition edge conflicts, if any. */
  conflicts: EdgeConflict[];
  warnings: string[];
}

export async function resolveComposition(request: ResolveCompositionRequest): Promise<ResolveCompositionResult> {
  return resolveCompositionFromCollectedEvidence(request, async () => {
    const { components, sourceFiles, sourceCapture, onProgress } = request;
    const runtimeFiles = await readCompositionFiles(components, sourceFiles, sourceCapture);
    throwIfAborted(request.signal);
    const capturedPathsByComponent = new Map<string, Set<string>>();
    for (const file of sourceCapture?.files ?? []) {
      for (const ref of file.componentRefs) {
        if (!ref.roles.includes('definition')) continue;
        const identity = JSON.stringify([ref.componentId, ref.name]);
        const paths = capturedPathsByComponent.get(identity) ?? new Set<string>();
        paths.add(file.canonicalPath);
        capturedPathsByComponent.set(identity, paths);
      }
    }
    const evidenceComponents = components.map((component) => {
      const identity = JSON.stringify([deriveComponentId(component.name, component.source), component.name]);
      const paths = capturedPathsByComponent.get(identity);
      const referenceIndex = component.componentFacts?.sourceObservations?.referenceIndex;
      const projected: SourceCallSiteComponent = {
        name: component.name,
        source: component.source,
        ...(component.sourcePath !== undefined ? { sourcePath: component.sourcePath } : {}),
        ...(referenceIndex !== undefined ? { componentFacts: { sourceObservations: { referenceIndex } } } : {}),
      };
      return paths?.size === 1 ? { ...projected, sourcePath: [...paths][0] } : projected;
    });
    const execute: NonNullable<ResolveCompositionRequest['execute']> = request.execute ?? runSourceAnalysis;
    return await execute(
      'composition',
      {
        files: runtimeFiles,
        components: evidenceComponents,
      },
      {
        signal: request.signal,
        onActivity: (activity) => onProgress?.({ kind: 'composition', phase: 'resolving', activity }),
      },
    );
  });
}

export async function resolveCompositionFromCollectedEvidence(
  request: Pick<ResolveCompositionRequest, 'components' | 'signal' | 'onProgress'>,
  collect: () => Promise<import('../../../source-analysis/types.js').SourceAnalysisTasks['composition']['output']>,
): Promise<ResolveCompositionResult> {
  const { components, onProgress } = request;
  throwIfAborted(request.signal);
  const warnings: string[] = [];
  onProgress?.({ kind: 'composition', phase: 'resolving', activity: 'Loading captured source files…' });
  throwIfAborted(request.signal);
  const { extraEdges, sourceCallSites } = await profileImportAsync('extraction.composition.collect', collect);
  throwIfAborted(request.signal);
  onProgress?.({
    kind: 'composition',
    phase: 'resolving',
    activity: 'Merging declared relationships and structural slots…',
  });
  const result = await profileImportAsync('extraction.composition.resolve', () =>
    resolveMapping({
      components,
      ...(extraEdges.length > 0 ? { extraEdges } : {}),
      sourceCallSiteEvidence: sourceCallSites.accepted,
      sourceCallSiteRejections: sourceCallSites.rejected,
      sourceCallSiteCoverage: sourceCallSites.coverage,
    }),
  );
  throwIfAborted(request.signal);

  onProgress?.({
    kind: 'composition',
    phase: 'done',
    activity: `${sourceCallSites.accepted.length} source call-site observations collected · partial caller coverage${
      sourceCallSites.coverage.components.some((component) => component.outcome === 'unknown')
        ? ' — unobserved callers remain unknown'
        : ''
    }`,
  });

  for (const w of result.warnings) warnings.push(`composition — ${w}`);

  return {
    components: result.components as RawComponentDefinition[],
    phase: 'done',
    conflicts: result.conflicts,
    warnings,
    sourceComposition: result.sourceComposition,
    sourceCallSiteEvidence: result.sourceCallSiteEvidence,
    sourceCallSiteRejections: result.sourceCallSiteRejections,
    sourceCallSiteCoverage: result.sourceCallSiteCoverage,
  };
}
