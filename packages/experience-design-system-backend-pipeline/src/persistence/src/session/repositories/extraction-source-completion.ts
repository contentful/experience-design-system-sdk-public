import { profileImportSync } from '../../../../profiling/import-profile.js';
import { currentImportWorkTiming, profileImportWork } from '../../../../profiling/work-timing.js';
import { createHash } from 'node:crypto';
import type { SharedSource } from '@contentful/experience-design-system-types';
import type { RawComponentDefinition } from '../../../../steps/extraction/src/types/component.js';
import type { SourceCapture } from '../../../../steps/extraction/source-evidence/types.js';
import type { StoredSourceReferenceIndex } from '../../../../steps/extraction/src/types/source-references.js';
import type {
  SourceCallerCoverage,
  SourceCallSiteRejection,
} from '../../../../steps/composition/src/helpers/edges/source-call-site-evidence.js';
import {
  bindSourceCandidatesToCapture,
  stampSourceCandidatesWithBindings,
  type CapturedSourceHashBinding,
} from '../../../../steps/extraction/src/candidates/bind-source-candidates.js';
import { readSourceInventory } from '../../../../steps/extraction/source-evidence/discovery-validation.js';
import { readSourceReferences } from '../../../../steps/extraction/src/component-facts/source-reference-validation.js';
import { readComponentFacts, type ComponentFactsRead } from './component-facts-validation.js';
import { bindSavedSourceReferences } from './source-reference-binding.js';
import { createCapturedLocationBinder, type CapturedLocationBinder } from './captured-file-lookup.js';
import { deriveComponentId } from '../helpers/components/derive-component-id.js';
import { serializeRepresentationCandidates, type StoredPropCandidates } from './representation-candidates.js';
import { splitCapturedObservationStatus, type CapturedSignalStatus } from './component-signals.js';
import { prepareSourceTypeGraphs, type PreparedSourceTypeGraphs } from './source-type-graphs.js';
import { preparePropForwards, type PreparedPropForwards } from './prop-forwards.js';
import type { ExtractionDiagnostics } from '../../../../steps/extraction/src/candidates/types.js';

export interface ExtractionSourceCompletionInput {
  components: RawComponentDefinition[];
  observations: Pick<NonNullable<SharedSource['observations']>, 'composition'> & {
    rejected: SourceCallSiteRejection[];
    callerCoverage?: SourceCallerCoverage;
  };
  extractionDiagnostics?: ExtractionDiagnostics;
}

export interface ExtractionSourceCompletionBindings {
  candidate: CapturedSourceHashBinding;
  closure: CapturedSourceHashBinding;
  bindLocation: CapturedLocationBinder;
  withinCurrent<T>(work: () => T): T;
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
  sourceTypeGraphs: PreparedSourceTypeGraphs;
  propForwards: PreparedPropForwards;
  representationCandidates: ReadonlyMap<string, ReadonlyMap<string, StoredPropCandidates>>;
  observations: NonNullable<SharedSource['observations']>;
  referenceIndexes: StoredSourceReferenceIndex[];
  capturedSignals: CapturedSignalStatus[];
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
  const factsReads: ComponentFactsRead[] = [];
  const bindingComponents: RawComponentDefinition[] = profileImportSync('extraction.bind.validate-facts', () =>
    input.components.map((component, index) => {
      const read = readComponentFacts(component.componentFacts);
      factsReads.push(read);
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
  const withinCurrent = <T>(work: () => T): T =>
    source.kind === 'capture' ? work() : source.bindings.withinCurrent(work);
  const referenceIndexes = profileImportWork('extraction.bind.references', () =>
    withinCurrent(() =>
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
        return [
          {
            index: bindSavedSourceReferences(index, capturedLocations),
            owner: {
              componentId: deriveComponentId(component.name, component.source),
              name: component.name,
              source: component.source,
            },
          },
        ];
      }),
    ),
  );
  const boundComponents = profileImportSync('extraction.bind.graphs', () =>
    source.kind === 'capture'
      ? bindSourceCandidatesToCapture(bindingComponents, source.capture.files)
      : withinCurrent(() => stampSourceCandidatesWithBindings(bindingComponents, source.bindings)),
  );
  const bindLocation = createCapturedLocationBinder(capturedLocations);
  const provenComponents = withinCurrent(() =>
    boundComponents.map((component) =>
      component.props.some((prop) => prop.omissionProof)
        ? {
            ...component,
            props: component.props.map((prop) =>
              prop.omissionProof
                ? {
                    ...prop,
                    omissionProof: { ...prop.omissionProof, calls: prop.omissionProof.calls.map(bindLocation) },
                  }
                : prop,
            ),
          }
        : component,
    ),
  );
  const stored = splitCapturedObservationStatus({
    rejected: input.observations.rejected,
    callerCoverage: input.observations.callerCoverage,
    referenceIndexes,
  });
  const candidateDigests = profileImportSync('extraction.bind.candidate-digests', () =>
    Object.fromEntries(
      boundComponents.map((component) => [
        deriveComponentId(component.name, component.source),
        candidateEvidenceDigest(component),
      ]),
    ),
  );
  const components = provenComponents.map((component, index) =>
    unavailableComponentFacts.has(index)
      ? { ...component, componentFacts: unavailableComponentFacts.get(index) }
      : component,
  );
  const sourceTypeGraphs = profileImportSync('extraction.bind.type-graphs', () =>
    withinCurrent(() => prepareSourceTypeGraphs(boundComponents, bindLocation)),
  );
  const propForwards = profileImportWork('extraction.prop-forwards', () => {
    const prepared = preparePropForwards(input.components, factsReads);
    currentImportWorkTiming()?.count('recordCount', prepared.rows.length);
    currentImportWorkTiming()?.count('unresolvedForwards', prepared.unresolved);
    currentImportWorkTiming()?.count('transformedForwards', prepared.transformed);
    return prepared;
  });
  const representationCandidates = profileImportSync('extraction.representation-candidates', () =>
    withinCurrent(
      () =>
        new Map(
          components.map((component, index) => {
            const componentId = deriveComponentId(component.name, component.source);
            const read = factsReads[index]!;
            const boundRead =
              read.status === 'available' ? { status: read.status, facts: component.componentFacts } : read;
            return [
              componentId,
              serializeRepresentationCandidates(component, componentId, boundRead, bindLocation),
            ] as const;
          }),
        ),
    ),
  );
  return {
    components,
    candidateDigests,
    sourceTypeGraphs,
    propForwards,
    representationCandidates,
    observations: withStoryEvidence(
      {
        ...(input.observations.composition ? { composition: input.observations.composition } : {}),
        ...(stored.referenceIndexes.length ? { referenceIndexes: stored.referenceIndexes } : {}),
        ...(input.extractionDiagnostics?.modules.length ? { modules: input.extractionDiagnostics.modules } : {}),
      },
      input.components,
    ),
    referenceIndexes: stored.referenceIndexes,
    capturedSignals: stored.statuses,
  };
}
