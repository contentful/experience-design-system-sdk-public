import type { RawComponentDefinition } from '../../../../extraction/src/types/component.js';
import type { CompositionClaim, CompositionEdge } from './interchange-schema.js';
import { mergeEdges, type EdgeConflict } from './merge-edges.js';
import { applyCompositionEdges } from './apply-mapping.js';
import { promoteStructuralClaims } from './promote-structural-claims.js';
import type { SourceCallSiteEvidence, SourceCallSiteRejection } from './source-call-site-evidence.js';
import type { SharedSourceCallerCoverage } from '@contentful/experience-design-system-types';

export type ResolveMappingResult = {
  components: RawComponentDefinition[];
  edges: CompositionEdge[];
  conflicts: EdgeConflict[];
  sourceComposition: { claims: CompositionClaim[]; conflicts: EdgeConflict[] };
  warnings: string[];
  sourceCallSiteEvidence: SourceCallSiteEvidence[];
  sourceCallSiteRejections: SourceCallSiteRejection[];
  sourceCallSiteCoverage?: SharedSourceCallerCoverage;
};

export async function resolveMapping(input: {
  components: RawComponentDefinition[];
  extraEdges?: CompositionEdge[];
  sourceCallSiteEvidence?: SourceCallSiteEvidence[];
  sourceCallSiteRejections?: SourceCallSiteRejection[];
  sourceCallSiteCoverage?: SharedSourceCallerCoverage;
}): Promise<ResolveMappingResult> {
  const collected: CompositionEdge[] = [];

  for (const c of input.components) {
    for (const slot of c.slots) {
      for (const child of slot.allowedComponents ?? []) {
        collected.push({
          parent: c.name,
          child,
          slot: slot.name,
          provenance: 'typed-slot',
          source: { path: c.sourcePath ?? c.source, reference: `slots.${slot.name}.allowedComponents` },
        });
      }
    }
  }

  for (const c of input.components) {
    for (const slot of c.slots) {
      for (const child of slot.structuralAllowedComponents ?? []) {
        collected.push({
          parent: c.name,
          child,
          slot: slot.name,
          provenance: 'structural',
          source: { path: c.sourcePath ?? c.source, reference: `slots.${slot.name}.structuralAllowedComponents` },
        });
      }
    }
  }

  if (input.extraEdges) collected.push(...input.extraEdges);

  const merged = mergeEdges(collected);

  const applied = applyCompositionEdges(input.components, merged.edges);
  const warnings = [
    ...applied.warnings,
    ...merged.conflicts.map(
      (conflict) =>
        `composition target alternatives on ${conflict.parent}→${conflict.child}: retained ${conflict.claims.length} claims`,
    ),
  ];

  return {
    components: promoteStructuralClaims(applied.components, applied.claims),
    edges: merged.edges,
    conflicts: merged.conflicts,
    sourceComposition: { claims: applied.claims, conflicts: merged.conflicts },
    warnings,
    sourceCallSiteEvidence: [...(input.sourceCallSiteEvidence ?? [])],
    sourceCallSiteRejections: [...(input.sourceCallSiteRejections ?? [])],
    ...(input.sourceCallSiteCoverage ? { sourceCallSiteCoverage: input.sourceCallSiteCoverage } : {}),
  };
}
