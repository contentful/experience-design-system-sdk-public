import { createHash } from 'node:crypto';
import { createRequire as createModuleRequire } from 'node:module';
import { dirname } from 'node:path';
import { contentDigest } from '@contentful/experience-design-system-types';
import type { SourceTypeGraph, SourceTypeNode } from './types.js';

export type SourceTypePathStep = NonNullable<SourceTypeNode['path']>[number];
export type SourceTypeEdgeKind = SourceTypePathStep['kind'];

export interface SourceTypeEdge {
  kind: SourceTypeEdgeKind;
  key: string;
  occurrence: Record<string, unknown> | null;
  childId: string;
}

export interface SourceTypeNodeParts {
  content: Record<string, unknown>;
  edges: SourceTypeEdge[];
}

export const SOURCE_GRAPH_LIMITATIONS: readonly string[] = Object.freeze([
  'compiler-internal-type-resolution-is-not-preemptible',
  'ts-morph-property-wrapper-allocation-is-not-bounded-by-source-node-budget',
]);
export const SOURCE_GRAPH_LIMITS: Readonly<SourceTypeGraph['limits']> = Object.freeze({
  maxDepth: 16,
  maxNodes: 512,
  maxFields: 4096,
  maxEdges: 4096,
});

export const TYPESCRIPT_LIB = '<typescript-lib>/';
let libraryDirectory: string | null | undefined;
export function typescriptLibDirectory(): string | null {
  if (libraryDirectory === undefined)
    try {
      libraryDirectory = `${dirname(createModuleRequire(import.meta.url).resolve('typescript/lib/lib.d.ts'))}/`;
    } catch {
      libraryDirectory = null;
    }
  return libraryDirectory;
}

const NUMERIC_EDGE_KINDS: ReadonlySet<SourceTypeEdgeKind> = new Set(['union', 'intersection', 'tuple', 'item']);

export function sourceTypePathStep(kind: SourceTypeEdgeKind, key: string): SourceTypePathStep {
  return { kind, key: NUMERIC_EDGE_KINDS.has(kind) ? Number(key) : key };
}

export function childSourceKeyPath(keys: readonly string[], kind: SourceTypeEdgeKind, key: string | number): string[] {
  if (kind === 'field' || kind === 'tuple') return [...keys, String(key)];
  if (kind === 'item') return [...keys, '[]'];
  if (kind === 'index') return [...keys, `[${key}]`];
  return [...keys];
}

export function sourceTypeOccurrenceId(contentId: string, path: readonly SourceTypePathStep[]): string {
  return `s${createHash('sha256')
    .update(JSON.stringify([contentId, path]))
    .digest('hex')
    .slice(0, 24)}`;
}

export function sourceTypeNodeParts(
  node: SourceTypeNode,
  nodes: ReadonlyMap<string, SourceTypeNode>,
): SourceTypeNodeParts {
  const {
    id: _id,
    path,
    keyPath: _keyPath,
    compilerIdentity: _identity,
    required: _required,
    declarations,
    fields,
    alternatives,
    items,
    indexSignatures,
    tupleElements,
    ...rest
  } = node;
  const content: SourceTypeNodeParts['content'] = { ...rest, declarations: declarations.slice(1) };
  const edges: SourceTypeEdge[] = [];
  if (node.kind === 'reference') {
    if (alternatives) content.cycleDepth = path!.length - nodes.get(alternatives[0]!)!.path!.length;
  } else if (alternatives) {
    content.alternatives = [];
    alternatives.forEach((childId, index) =>
      edges.push({ kind: node.kind as 'union' | 'intersection', key: String(index), occurrence: null, childId }),
    );
  }
  if (items) {
    content.items = [];
    if (tupleElements) content.tupleElements = [];
    items.forEach((childId, index) => {
      const element = tupleElements?.[index];
      edges.push({
        kind: node.kind === 'tuple' ? 'tuple' : 'item',
        key: String(index),
        occurrence: element ? { label: element.label, optional: element.optional, rest: element.rest } : null,
        childId,
      });
    });
  }
  if (fields) {
    content.fields = [];
    for (const { key, nodeId, path: _fieldPath, ...occurrence } of fields)
      edges.push({ kind: 'field', key, occurrence, childId: nodeId });
  }
  if (indexSignatures) {
    content.indexSignatures = [];
    for (const { keyType, valueNodeId } of indexSignatures)
      edges.push({ kind: 'index', key: keyType, occurrence: null, childId: valueNodeId });
  }
  return { content, edges };
}

export function assignSourceTypeIdentity(graph: SourceTypeGraph, stable: (value: unknown) => unknown): void {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const contentIds = new Map<string, string>();
  const contentId = (id: string): string => {
    const known = contentIds.get(id);
    if (known) return known;
    const { content, edges } = sourceTypeNodeParts(nodes.get(id)!, nodes);
    const digest = contentDigest(
      stable({
        content,
        edges: edges.map((edge) => [edge.kind, edge.key, edge.occurrence, contentId(edge.childId)]),
      }),
    );
    contentIds.set(id, digest);
    return digest;
  };
  const ids = new Map(graph.nodes.map((node) => [node.id, sourceTypeOccurrenceId(contentId(node.id), node.path!)]));
  const rename = (id: string): string => ids.get(id)!;
  for (const node of graph.nodes) {
    node.compilerIdentity = { typeId: contentIds.get(node.id)! };
    node.id = rename(node.id);
    if (node.alternatives) node.alternatives = node.alternatives.map(rename);
    if (node.items) node.items = node.items.map(rename);
    if (node.tupleElements)
      node.tupleElements = node.tupleElements.map((element) => ({ ...element, nodeId: rename(element.nodeId) }));
    if (node.fields) node.fields = node.fields.map((field) => ({ ...field, nodeId: rename(field.nodeId) }));
    if (node.indexSignatures)
      node.indexSignatures = node.indexSignatures.map((signature) => ({
        ...signature,
        valueNodeId: rename(signature.valueNodeId),
      }));
  }
  graph.rootId = rename(graph.rootId);
}
