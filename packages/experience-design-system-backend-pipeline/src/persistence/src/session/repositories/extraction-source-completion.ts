import { profileImportSync } from '../../../../profiling/import-profile.js';
import { currentImportWorkTiming, profileImportWork } from '../../../../profiling/work-timing.js';
import { createHash } from 'node:crypto';
import type { completeExtractionWithSourceEvidence } from './db.js';
import type { RawComponentDefinition } from '../../../../steps/extraction/src/types/component.js';
import type { SourceCapture } from '../../../../steps/extraction/source-evidence/types.js';
import type { SourceClosureCaptureBinding } from '../../../../steps/extraction/source-closure/source-evidence.js';
import type { SourceReferenceIndex } from '../../../../steps/extraction/src/types/source-references.js';
import {
  bindCompilerReadsToCapture,
  bindSourceCandidatesToCapture,
  bindSourceCandidatesWithBindings,
  type CapturedSourceHashBinding,
} from '../../../../steps/extraction/src/candidates/bind-source-candidates.js';
import { readSourceInventory } from '../../../../steps/extraction/source-evidence/discovery-validation.js';
import { readSourceReferences } from '../../../../steps/extraction/src/component-facts/source-reference-validation.js';
import { readComponentFacts } from './component-facts-validation.js';
import { bindSavedSourceReferences } from './source-reference-binding.js';
import type { CapturedLocationBinder } from './captured-file-lookup.js';
import { deriveComponentId } from '../helpers/components/derive-component-id.js';

export type ExtractionSourceCompletionInput = Pick<
  Parameters<typeof completeExtractionWithSourceEvidence>[1],
  'components' | 'observations' | 'extractionDiagnostics'
>;

export interface ExtractionSourceCompletionBindings {
  candidate: CapturedSourceHashBinding;
  closure: CapturedSourceHashBinding;
  compiler: CapturedSourceHashBinding;
  bindLocation: CapturedLocationBinder;
}

export type ExtractionSourceCompletionSource =
  | { kind: 'capture'; capture: Pick<SourceCapture, 'files' | 'inventory'> }
  | {
      kind: 'producer';
      inventory?: SourceCapture['inventory'];
      bindings: ExtractionSourceCompletionBindings;
    };

export interface PreparedExtractionSourceCompletion {
  components: RawComponentDefinition[];
  candidateDigests: Record<string, string>;
  observations: ExtractionSourceCompletionInput['observations'];
  extractionDiagnostics: ExtractionSourceCompletionInput['extractionDiagnostics'];
  closureComponentIndexes: readonly number[];
  referenceIndexes: SourceReferenceIndex[];
}

export function candidateEvidenceDigest(
  component: Pick<RawComponentDefinition, 'factSchemaVersion' | 'sourceCandidates' | 'sourceCandidateSources'>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        component.factSchemaVersion ?? null,
        component.sourceCandidates ?? null,
        component.sourceCandidateSources ?? [],
      ]),
    )
    .digest('hex');
}

export function withStoryEvidence<T extends object>(
  observations: T,
  components: readonly RawComponentDefinition[],
): T & { storyEvidence?: unknown[] } {
  const storyEvidence = components.flatMap((component) =>
    component.componentFacts?.storyEvidence
      ? [
          {
            componentId: deriveComponentId(component.name, component.source),
            ...component.componentFacts.storyEvidence,
          },
        ]
      : [],
  );
  return storyEvidence.length ? { ...observations, storyEvidence } : observations;
}

export function prepareExtractionSourceCompletion(
  input: ExtractionSourceCompletionInput,
  source: ExtractionSourceCompletionSource,
): PreparedExtractionSourceCompletion {
  const unavailableComponentFacts = new Map<number, RawComponentDefinition['componentFacts']>();
  const bindingComponents: RawComponentDefinition[] = profileImportSync('extraction.bind.validate-facts', () =>
    input.components.map((component, index) => {
      const read = readComponentFacts(component.componentFacts);
      if (read.status === 'available') return { ...component, componentFacts: read.facts! };
      if (component.componentFacts === undefined) return component;
      unavailableComponentFacts.set(index, component.componentFacts);
      const { componentFacts: _facts, ...raw } = component;
      return raw;
    }),
  );
  const inventory = source.kind === 'capture' ? source.capture.inventory : source.inventory;
  if (inventory && readSourceInventory(inventory).status !== 'available') {
    throw new Error('Invalid completed source inventory');
  }
  const capturedLocations = source.kind === 'capture' ? source.capture.files : source.bindings.bindLocation;
  const referenceIndexes = profileImportWork('extraction.bind.references', () =>
    input.components.flatMap((component) => {
      const index = component.componentFacts?.sourceObservations?.referenceIndex;
      if (!index) return [];
      if (
        readSourceReferences(index).status !== 'available' ||
        index.componentDeclarationId !== component.componentFacts?.sourceObservations?.componentDeclarationId
      ) {
        throw new Error('Invalid completed source reference index');
      }
      currentImportWorkTiming()?.count('recordCount');
      return [bindSavedSourceReferences(index, capturedLocations)];
    }),
  );
  const boundComponents = profileImportSync('extraction.bind.graphs', () =>
    source.kind === 'capture'
      ? bindSourceCandidatesToCapture(bindingComponents, source.capture.files)
      : bindSourceCandidatesWithBindings(bindingComponents, source.bindings),
  );
  const candidateDigests = profileImportSync('extraction.bind.candidate-digests', () =>
    Object.fromEntries(
      boundComponents.map((component) => [
        deriveComponentId(component.name, component.source),
        candidateEvidenceDigest(component),
      ]),
    ),
  );
  const closureComponentIndexes = boundComponents.flatMap((component, index) =>
    component.componentFacts?.sourceClosure ? [index] : [],
  );
  return {
    components: boundComponents.map((component, index) =>
      unavailableComponentFacts.has(index)
        ? { ...component, componentFacts: unavailableComponentFacts.get(index) }
        : component,
    ),
    candidateDigests,
    observations: withStoryEvidence(
      { ...input.observations, ...(referenceIndexes.length ? { referenceIndexes } : {}) },
      input.components,
    ),
    extractionDiagnostics: profileImportSync('extraction.bind.compiler-reads', () =>
      source.kind === 'capture'
        ? bindCompilerReadsToCapture(input.extractionDiagnostics, source.capture.files)
        : bindCompilerReadsToCapture(input.extractionDiagnostics, [], source.bindings.compiler),
    ),
    closureComponentIndexes,
    referenceIndexes,
  };
}

export function bindPreparedExtractionRows(
  prepared: PreparedExtractionSourceCompletion,
  identity: SourceClosureCaptureBinding,
): RawComponentDefinition[] {
  const captureBinding: SourceClosureCaptureBinding = {
    captureId: identity.captureId,
    captureDigest: identity.captureDigest,
    envelopeId: identity.envelopeId,
    envelopeDigest: identity.envelopeDigest,
    sessionId: identity.sessionId,
    extractionStepId: identity.extractionStepId,
  };
  const closureIndexes = new Set(prepared.closureComponentIndexes);
  return prepared.components.map((component, index) =>
    closureIndexes.has(index)
      ? {
          ...component,
          componentFacts: {
            ...component.componentFacts!,
            sourceClosure: { ...component.componentFacts!.sourceClosure!, captureBinding },
          },
        }
      : component,
  );
}
