import { contentDigest } from './content-digest.js';
import { cloneJson, freezeJson, type JsonValue } from './json-value.js';
import { prepareLogicalSourceGraph, type LogicalSourceGraph, type LogicalSourceNode } from './logical-source-graph.js';
import { nativeSourceRegion, sourceRecordFields } from './native-source-region.js';
import { LOCAL_NATIVE_PROPERTY_PROFILE, type PropertyModel } from './property-model.js';

export interface AnalysisRepresentationCandidates {
  identity: PropertyModel['identity'];
  profileDigest: string;
  candidateSetHash: string;
  status: 'prepared' | 'invalid';
  selectedCandidateId: null;
  logicalGraph?: LogicalSourceGraph;
  candidates: Array<{
    id: string;
    strategy: 'native' | 'component-model';
    requires: 'category-and-representation-decision';
  }>;
  diagnostics: string[];
}

export function representationProfileDigest(
  profile: JsonValue = LOCAL_NATIVE_PROPERTY_PROFILE as unknown as JsonValue,
): string {
  return contentDigest(profile);
}

export function logicalSourceGraphDiagnostics(graph: LogicalSourceGraph): string[] {
  return graph.coverage === 'complete-within-declared-bound' ? [] : ['Source coverage remains bounded or incomplete'];
}

export function prepareAnalysisRepresentationCandidates(
  model: Pick<PropertyModel, 'identity' | 'source'>,
  profile: JsonValue = LOCAL_NATIVE_PROPERTY_PROFILE as unknown as JsonValue,
): AnalysisRepresentationCandidates {
  const common = {
    identity: cloneJson(model.identity),
    profileDigest: representationProfileDigest(profile),
    selectedCandidateId: null,
  };
  let result: Omit<AnalysisRepresentationCandidates, 'candidateSetHash'>;
  try {
    const logicalGraph = prepareLogicalSourceGraph(model);
    const nodes = new Map(logicalGraph.nodes.map((node) => [node.id, node]));
    const strategies: Array<'native' | 'component-model'> = nativeSourceRegion(logicalGraph.rootId, nodes)
      ? ['native']
      : recordNeedsModel(logicalGraph.rootId, nodes)
        ? ['component-model']
        : [];
    result = {
      ...common,
      status: 'prepared',
      logicalGraph,
      candidates: strategies.map((strategy) => ({
        id: contentDigest({ ...common, source: model.source, strategy }),
        strategy,
        requires: 'category-and-representation-decision',
      })),
      diagnostics: logicalSourceGraphDiagnostics(logicalGraph),
    };
  } catch (error) {
    result = {
      ...common,
      status: 'invalid',
      candidates: [],
      diagnostics: [error instanceof Error ? error.message : 'Source graph unavailable'],
    };
  }
  return freezeJson(cloneJson({ ...result, candidateSetHash: contentDigest(result) }));
}

function recordNeedsModel(
  nodeId: string,
  nodes: ReadonlyMap<string, LogicalSourceNode>,
  seen = new Set<string>(),
): boolean {
  const node = nodes.get(nodeId);
  if (!node || seen.has(nodeId)) return false;
  seen.add(nodeId);
  if (node.indexSignatures?.length && !node.fields?.length)
    return node.indexSignatures.every(
      (signature) =>
        nativeSourceRegion(signature.valueNodeId, nodes, 'item') ||
        recordNeedsModel(signature.valueNodeId, nodes, seen),
    );
  if (sourceRecordFields(node, nodes)?.some((field) => !nativeSourceRegion(field.nodeId, nodes, 'field'))) return true;
  return [
    ...(['array', 'tuple'].includes(node.kind) ? (node.items ?? []) : []),
    ...(['reference', 'union'].includes(node.kind) ? (node.alternatives ?? []) : []),
    ...(node.indexSignatures ?? []).map((signature) => signature.valueNodeId),
  ].some((id) => recordNeedsModel(id, nodes, seen));
}
