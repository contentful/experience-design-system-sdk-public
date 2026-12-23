import type { DatabaseSync } from 'node:sqlite';
import {
  cloneJson,
  freezeJson,
  logicalSourceGraphDiagnostics,
  own,
  prepareAnalysisRepresentationCandidates,
  prepareLogicalSourceGraph,
  representationProfileDigest,
  type AnalysisRepresentationCandidates,
  type DefaultIntent,
  type LogicalSourceGraph,
  type LogicalSourceNode,
  type PropertyModel,
  type JsonValue,
  type CDFFieldDefinition,
} from '@contentful/experience-design-system-types';
import type { RawComponentDefinition } from '../../../../steps/extraction/src/types/component.js';
import type { SourceCandidate, SourceFactLocation } from '../../../../steps/extraction/src/candidates/types.js';
import type { CapturedLocationBinder } from './captured-file-lookup.js';
import {
  bindSourceTypeGraph,
  loadSourceGraphFromRow,
  PROP_SOURCE_GRAPH_COLUMNS,
  type PropSourceGraphRow,
  type SourceTypeGraphFiles,
} from './source-type-graphs.js';
import { readComponentFacts, type ComponentFactsRead } from './component-facts-validation.js';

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

type RevisionLocation = Pick<SourceFactLocation, 'canonicalPath' | 'textHash'>;

export function sourceRevision(
  graph: {
    nodes: ReadonlyArray<{
      declarations?: readonly RevisionLocation[];
      fields?: ReadonlyArray<{ declarations?: readonly RevisionLocation[] }>;
    }>;
  },
  declarations: readonly RevisionLocation[] = [],
): string {
  return [
    ...new Set(
      [
        ...declarations,
        ...graph.nodes.flatMap((node) => [
          ...(node.declarations ?? []),
          ...(node.fields?.flatMap((field) => field.declarations ?? []) ?? []),
        ]),
      ].map((location) => `${location.canonicalPath ?? ''}:${location.textHash ?? ''}`),
    ),
  ]
    .sort()
    .join('|');
}

function buildSourcePropertyModel(
  candidate: SourceCandidate,
  componentId: string,
  useEvidence: SourceUseEvidence,
): PropertyModel | undefined {
  const fact = candidate.facts;
  if (!fact?.sourceGraph) return;
  const revision = sourceRevision(fact.sourceGraph, fact.declarations);
  return cloneJson({
    identity: {
      componentId,
      propertyId: JSON.stringify([componentId, candidate.name]),
      key: candidate.name,
      sourceRevision: revision,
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

export function bindComponentSourceGraphs(
  component: RawComponentDefinition,
  bindLocation: CapturedLocationBinder,
): RawComponentDefinition {
  return {
    ...component,
    sourceCandidates: component.sourceCandidates?.map((candidate) =>
      candidate.facts?.sourceGraph
        ? {
            ...candidate,
            facts: { ...candidate.facts, sourceGraph: bindSourceTypeGraph(candidate.facts.sourceGraph, bindLocation) },
          }
        : candidate,
    ),
  };
}

export interface StoredPropCandidates {
  candidates?: string;
  defaults?: string;
}

export function serializeRepresentationCandidates(
  component: RawComponentDefinition,
  componentId: string,
  factsRead?: ComponentFactsRead,
  bindLocation?: CapturedLocationBinder,
): ReadonlyMap<string, StoredPropCandidates> {
  const models = prepareSourcePropertyModels(
    bindLocation ? bindComponentSourceGraphs(component, bindLocation) : component,
    componentId,
    factsRead,
  );
  const firstCandidates = new Map<string, SourceCandidate>();
  for (const candidate of component.sourceCandidates ?? [])
    if (!firstCandidates.has(candidate.name)) firstCandidates.set(candidate.name, candidate);
  const serialized = new Map<string, StoredPropCandidates>();
  for (const { name } of component.props) {
    const model = models.model(name);
    const prepared = model ? prepareAnalysisRepresentationCandidates(model) : undefined;
    const sourceDefault = model ? model.source.default : (firstCandidates.get(name)?.facts?.sourceDefault ?? undefined);
    const entry: StoredPropCandidates = {
      ...(model && prepared ? { candidates: JSON.stringify(storedRepresentationCandidates(prepared, model)) } : {}),
      ...(sourceDefault
        ? { defaults: JSON.stringify(storedSourceDefaults(sourceDefault, prepared?.logicalGraph)) }
        : {}),
    };
    if (entry.candidates !== undefined || entry.defaults !== undefined) serialized.set(name, entry);
  }
  return serialized;
}

type SourceDefault = Pick<NonNullable<PropertyModel['source']['default']>, 'state' | 'value' | 'reason'>;

export interface StoredSourceDefaults extends SourceDefault {
  paths?: string[];
}

function sourceDefaultAt(value: JsonValue, path: LogicalSourceNode['path']): JsonValue {
  let current = value;
  for (const segment of path)
    if (segment.kind === 'field') current = (current as Record<string, JsonValue>)[segment.key as string]!;
  return current;
}

export function sourceDefaultPathKey(path: LogicalSourceNode['path']): string {
  return JSON.stringify(path.map((segment) => [segment.kind, segment.key]));
}

function storedSourceDefaults(fact: SourceDefault, logicalGraph?: LogicalSourceGraph): StoredSourceDefaults {
  const rootLength = logicalGraph?.nodes.find((node) => node.id === logicalGraph.rootId)?.path.length ?? 0;
  const paths = new Set<string>();
  for (const node of logicalGraph?.nodes ?? [])
    if (node.defaultIntent && node.path.length > rootLength)
      paths.add(sourceDefaultPathKey(node.path.slice(rootLength)));
  return {
    ...(fact.state ? { state: fact.state } : {}),
    ...(own(fact, 'value') ? { value: fact.value } : {}),
    ...(fact.reason !== undefined ? { reason: fact.reason } : {}),
    ...(paths.size ? { paths: [...paths] } : {}),
  };
}

export interface StoredRepresentationCandidates {
  candidateSetHash: string;
  candidates: Array<Pick<AnalysisRepresentationCandidates['candidates'][number], 'id' | 'strategy'>>;
  sourceRevision?: string;
  invalid?: string[];
}

export function offersModel(stored: StoredRepresentationCandidates): boolean {
  const strategies = stored.candidates.map((candidate) => candidate.strategy);
  return strategies.includes('component-model') && !strategies.includes('native');
}

function storedRepresentationCandidates(
  prepared: AnalysisRepresentationCandidates,
  model: PropertyModel,
): StoredRepresentationCandidates {
  return {
    candidateSetHash: prepared.candidateSetHash,
    candidates: prepared.candidates.map(({ id, strategy }) => ({ id, strategy })),
    ...(sourceRevision(model.source.graph) === prepared.identity.sourceRevision
      ? {}
      : { sourceRevision: prepared.identity.sourceRevision }),
    ...(prepared.status === 'invalid' ? { invalid: prepared.diagnostics } : {}),
  };
}

function storedIdentity(
  stored: StoredRepresentationCandidates,
  componentId: string,
  key: string,
  graph: PropertyModel['source']['graph'],
): PropertyModel['identity'] {
  return {
    componentId,
    propertyId: JSON.stringify([componentId, key]),
    key,
    sourceRevision: stored.sourceRevision ?? sourceRevision(graph),
    nodeId: graph.rootId,
  };
}

export interface StoredPropSource {
  stored: StoredRepresentationCandidates;
  defaults: StoredSourceDefaults | null;
  graph: PropertyModel['source']['graph'];
  typeText: string;
  defaultExpression: string | null;
  shapeJson: string | null;
}

export function loadStoredPropSource(
  db: DatabaseSync,
  sessionId: string,
  files: SourceTypeGraphFiles,
  componentId: string,
  name: string,
): StoredPropSource {
  const row = db
    .prepare(
      `SELECT type, default_value, source_shape, representation_candidates_json, source_defaults_json, ${PROP_SOURCE_GRAPH_COLUMNS} FROM raw_props WHERE session_id = ? AND component_id = ? AND name = ?`,
    )
    .get(sessionId, componentId, name) as
    | (PropSourceGraphRow & {
        type: string;
        default_value: string | null;
        source_shape: string | null;
        representation_candidates_json: string | null;
        source_defaults_json: string | null;
      })
    | undefined;
  if (!row) throw new Error('Expected one exact source input');
  if (row.representation_candidates_json === null && row.source_root_id === null)
    throw new Error(
      'Source graph unavailable for this input; re-run extraction if this session predates stored source graphs',
    );
  const graph =
    row.representation_candidates_json === null ? undefined : loadSourceGraphFromRow(db, sessionId, row, files);
  if (!graph) throw new Error('Representation candidates were not stored for this input; re-run extraction');
  return {
    stored: JSON.parse(row.representation_candidates_json!) as StoredRepresentationCandidates,
    defaults: row.source_defaults_json === null ? null : (JSON.parse(row.source_defaults_json) as StoredSourceDefaults),
    graph,
    typeText: row.type,
    defaultExpression: row.default_value,
    shapeJson: row.source_shape,
  };
}

export function storedPropertyModel(source: StoredPropSource, componentId: string, key: string): PropertyModel {
  const { paths: _paths, ...sourceDefault } = source.defaults ?? {};
  return {
    identity: storedIdentity(source.stored, componentId, key, source.graph),
    source: {
      typeText: source.typeText,
      graph: source.graph,
      shape: source.shapeJson === null ? null : (JSON.parse(source.shapeJson) as CDFFieldDefinition),
      ...(source.defaults ? { default: { expression: source.defaultExpression ?? '', ...sourceDefault } } : {}),
      observations: [],
    },
    defaultIntent: { action: 'absent' },
  };
}

export function expandRepresentationCandidates(
  stored: StoredRepresentationCandidates,
  defaults: StoredSourceDefaults | null,
  componentId: string,
  key: string,
  graph: PropertyModel['source']['graph'],
): AnalysisRepresentationCandidates {
  const identity = storedIdentity(stored, componentId, key, graph);
  const common = {
    identity,
    profileDigest: representationProfileDigest(),
    candidateSetHash: stored.candidateSetHash,
    selectedCandidateId: null,
    candidates: stored.candidates.map((candidate) => ({
      ...candidate,
      requires: 'category-and-representation-decision' as const,
    })),
  };
  if (stored.invalid) return { ...common, status: 'invalid', diagnostics: stored.invalid };
  const paths = new Set(defaults?.paths);
  const defaultAt = (path: LogicalSourceNode['path']): DefaultIntent | undefined =>
    defaults?.state === 'value' && own(defaults, 'value') && (!path.length || paths.has(sourceDefaultPathKey(path)))
      ? { action: 'set', value: cloneJson(sourceDefaultAt(defaults.value!, path)) }
      : undefined;
  const logicalGraph = prepareLogicalSourceGraph({ identity, source: { graph } }, defaultAt);
  return { ...common, status: 'prepared', logicalGraph, diagnostics: logicalSourceGraphDiagnostics(logicalGraph) };
}
