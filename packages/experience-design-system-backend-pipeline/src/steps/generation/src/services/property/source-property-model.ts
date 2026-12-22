import {
  cloneJson,
  freezeJson,
  prepareAnalysisRepresentationCandidates,
  type AnalysisRepresentationCandidates,
  type PropertyModel,
  type JsonValue,
} from '@contentful/experience-design-system-types';
import type { RawComponentDefinition } from '../../../../extraction/src/types/component.js';
import type { SourceCandidate, SourceFactLocation } from '../../../../extraction/src/candidates/types.js';
import {
  readComponentFacts,
  type ComponentFactsRead,
} from '../../../../../persistence/src/session/repositories/component-facts-validation.js';

type SourceUseEvidence = NonNullable<PropertyModel['source']['useEvidence']>;

export interface PreparedSourcePropertyModels {
  readonly propertyNames: readonly string[];
  model(propertyName: string): PropertyModel | undefined;
}

function prepareUseEvidence(
  component: RawComponentDefinition,
  read: ComponentFactsRead,
): ReadonlyMap<string, SourceUseEvidence> {
  const savedStatus = component.componentEvidenceReadStatus;
  const admitted =
    read.status === 'available' && (savedStatus === undefined || savedStatus === 'available')
      ? read.facts?.sourceObservations?.inputOutput
      : undefined;
  const inputs = new Map(admitted?.inputs.map((input) => [input.name, input]));
  const summaries = new Map(
    admitted?.summaries.map((summary) => [
      summary.inputName,
      { state: summary.state, witnessIds: new Set(summary.witnessIds) },
    ]),
  );
  const currentLocation = (location: SourceFactLocation): boolean =>
    savedStatus === undefined
      ? location.binding === 'verified' || location.binding === 'unverified'
      : location.binding === 'verified';
  const positiveReferences = new Set<string>();
  for (const witness of admitted?.witnesses ?? []) {
    const input = inputs.get(witness.inputName);
    const summary = summaries.get(witness.inputName);
    if (
      input?.rootSymbolId === witness.rootSymbolId &&
      witness.context === 'returned' &&
      (witness.kind === 'returned-value' || witness.kind === 'intrinsic-attribute') &&
      witness.strength !== 'unknown' &&
      witness.reasons.length === 0 &&
      summary?.state === 'positive' &&
      summary.witnessIds.has(witness.id) &&
      currentLocation(input.declaration) &&
      currentLocation(witness.location) &&
      witness.via.every(currentLocation) &&
      witness.conditions.every((condition) => currentLocation(condition.location)) &&
      (!witness.destination || currentLocation(witness.destination.location)) &&
      witness.enclosing.every((destination) => currentLocation(destination.location))
    )
      positiveReferences.add(witness.id);
  }
  const byProperty = new Map<string, SourceUseEvidence>();
  const witnesses: unknown = component.componentFacts?.sourceObservations?.inputOutput?.witnesses;
  for (const witness of Array.isArray(witnesses) ? witnesses : []) {
    if (!witness || typeof witness.id !== 'string' || typeof witness.inputName !== 'string') continue;
    let evidence = byProperty.get(witness.inputName);
    if (!evidence) byProperty.set(witness.inputName, (evidence = []));
    evidence.push({
      reference: witness.id,
      status: positiveReferences.has(witness.id) ? 'output-flow-found' : 'unresolved',
    });
  }
  return byProperty;
}

function buildSourcePropertyModel(
  candidate: SourceCandidate,
  componentId: string,
  useEvidence: SourceUseEvidence,
): PropertyModel | undefined {
  const fact = candidate.facts;
  if (!fact?.sourceGraph) return;
  const sourceRevision = [
    ...new Set(
      [
        ...fact.declarations,
        ...fact.sourceGraph.nodes.flatMap((node) => [
          ...node.declarations,
          ...(node.fields?.flatMap((field) => field.declarations ?? []) ?? []),
        ]),
      ].map((location) => `${location.canonicalPath ?? ''}:${location.textHash ?? ''}`),
    ),
  ]
    .sort()
    .join('|');
  return cloneJson({
    identity: {
      componentId,
      propertyId: JSON.stringify([componentId, candidate.name]),
      key: candidate.name,
      sourceRevision,
      nodeId: fact.sourceGraph.rootId,
    },
    source: {
      typeText: fact.sourceTypeText,
      graph: fact.sourceGraph,
      shape: fact.advisoryShape,
      ...(fact.sourceDefault ? { default: fact.sourceDefault } : {}),
      observations: [],
      useEvidence,
      originalFacts: candidate as unknown as JsonValue,
    },
    defaultIntent: { action: 'absent' },
  });
}

export function prepareSourcePropertyModels(
  component: RawComponentDefinition,
  componentId = component.name,
  factsRead?: ComponentFactsRead,
): PreparedSourcePropertyModels {
  const candidates = new Map<string, SourceCandidate>();
  for (const candidate of component.sourceCandidates ?? [])
    if (!candidates.has(candidate.name)) candidates.set(candidate.name, candidate);
  const propertyNames = (component.sourceCandidates ?? []).flatMap((candidate) =>
    candidate.facts?.sourceGraph ? [candidate.name] : [],
  );
  const models = new Map<string, PropertyModel>();
  if (propertyNames.length) {
    const evidence = prepareUseEvidence(component, factsRead ?? readComponentFacts(component.componentFacts));
    for (const [name, candidate] of candidates) {
      const model = buildSourcePropertyModel(candidate, componentId, evidence.get(name) ?? []);
      if (model) models.set(name, freezeJson(model));
    }
  }
  return Object.freeze({
    propertyNames: Object.freeze(propertyNames),
    model: (propertyName: string) => models.get(propertyName),
  });
}

export function serializeRepresentationCandidates(
  component: RawComponentDefinition,
  componentId: string,
  factsRead?: ComponentFactsRead,
): ReadonlyMap<string, string> {
  const models = prepareSourcePropertyModels(component, componentId, factsRead);
  const serialized = new Map<string, string>();
  for (const { name } of component.props) {
    const model = models.model(name);
    if (model) serialized.set(name, JSON.stringify(storedRepresentationCandidates(model)));
  }
  return serialized;
}

export type StoredRepresentationCandidates = Omit<
  AnalysisRepresentationCandidates,
  'identity' | 'selectedCandidateId' | 'candidates'
> & {
  identity: Pick<AnalysisRepresentationCandidates['identity'], 'sourceRevision' | 'nodeId'>;
  candidates: Array<Omit<AnalysisRepresentationCandidates['candidates'][number], 'requires'>>;
};

function storedRepresentationCandidates(model: PropertyModel): StoredRepresentationCandidates {
  const {
    identity: { sourceRevision, nodeId },
    selectedCandidateId: _selected,
    candidates,
    ...rest
  } = prepareAnalysisRepresentationCandidates(model);
  return {
    ...rest,
    identity: { sourceRevision, nodeId },
    candidates: candidates.map(({ requires: _requires, ...candidate }) => candidate),
  };
}

export function expandRepresentationCandidates(
  stored: StoredRepresentationCandidates,
  componentId: string,
  key: string,
): AnalysisRepresentationCandidates {
  return {
    ...stored,
    identity: { componentId, propertyId: JSON.stringify([componentId, key]), key, ...stored.identity },
    selectedCandidateId: null,
    candidates: stored.candidates.map((candidate) => ({
      ...candidate,
      requires: 'category-and-representation-decision',
    })),
  };
}
