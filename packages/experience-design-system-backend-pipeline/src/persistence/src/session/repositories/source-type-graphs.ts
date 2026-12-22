import type { DatabaseSync } from 'node:sqlite';
import type { RawComponentDefinition } from '../../../../steps/extraction/src/types/component.js';
import type {
  SourceFactLocation,
  SourceTypeGraph,
  SourceTypeNode,
} from '../../../../steps/extraction/src/candidates/types.js';
import {
  SOURCE_GRAPH_LIMITATIONS,
  SOURCE_GRAPH_LIMITS,
  childSourceKeyPath,
  sourceTypeNodeParts,
  sourceTypeOccurrenceId,
  sourceTypePathStep,
  type SourceTypeEdgeKind,
  type SourceTypePathStep,
} from '../../../../steps/extraction/src/candidates/source-type-identity.js';
import { deriveComponentId } from '../helpers/components/derive-component-id.js';

export const SOURCE_TYPE_GRAPH_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS type_nodes (
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  node_id       TEXT NOT NULL,
  kind          TEXT NOT NULL,
  type_text     TEXT NOT NULL,
  content_json  TEXT NOT NULL,
  PRIMARY KEY (session_id, node_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS type_edges (
  session_id       TEXT NOT NULL,
  parent_id        TEXT NOT NULL,
  ordinal          INTEGER NOT NULL,
  edge_kind        TEXT NOT NULL CHECK (edge_kind IN ('field', 'union', 'intersection', 'tuple', 'item', 'index')),
  key              TEXT NOT NULL,
  child_id         TEXT NOT NULL,
  occurrence_json  TEXT,
  PRIMARY KEY (session_id, parent_id, ordinal),
  FOREIGN KEY (session_id, parent_id) REFERENCES type_nodes(session_id, node_id) ON DELETE CASCADE,
  FOREIGN KEY (session_id, child_id) REFERENCES type_nodes(session_id, node_id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_type_edges_child ON type_edges(session_id, child_id);
`;

interface StoredSourceGraphEnvelope {
  required: boolean;
  declaration: SourceFactLocation;
  used?: SourceTypeGraph['used'];
  coverage: SourceTypeGraph['coverage'];
  omittedCount: number;
  reuses?: Array<[parent: number, ordinal: number, node: number]>;
}

interface TypeNodeRow {
  kind: string;
  typeText: string;
  contentJson: string;
}

interface TypeEdgeRow {
  ordinal: number;
  kind: SourceTypeEdgeKind;
  key: string;
  childId: string;
  occurrenceJson: string | null;
}

export interface PreparedSourceTypeGraphs {
  nodes: ReadonlyMap<string, TypeNodeRow>;
  edges: ReadonlyMap<string, readonly TypeEdgeRow[]>;
  props: ReadonlyMap<string, ReadonlyMap<string, { rootId: string; graphJson: string }>>;
}

const contentIdOf = (node: SourceTypeNode): string => {
  const id = node.compilerIdentity?.typeId;
  if (!id) throw new Error('Source type node has no content identity');
  return id;
};

const samePath = (left: readonly SourceTypePathStep[] | undefined, right: readonly SourceTypePathStep[]): boolean =>
  left?.length === right.length &&
  left.every((step, index) => step.kind === right[index]!.kind && step.key === right[index]!.key);

export function prepareSourceTypeGraphs(components: readonly RawComponentDefinition[]): PreparedSourceTypeGraphs {
  const nodes = new Map<string, TypeNodeRow>();
  const edges = new Map<string, TypeEdgeRow[]>();
  const props = new Map<string, Map<string, { rootId: string; graphJson: string }>>();
  for (const component of components) {
    const graphs = new Map<string, SourceTypeGraph>();
    for (const candidate of component.sourceCandidates ?? [])
      if (!graphs.has(candidate.name) && candidate.facts?.sourceGraph)
        graphs.set(candidate.name, candidate.facts.sourceGraph);
    const stored = new Map<string, { rootId: string; graphJson: string }>();
    for (const { name } of component.props) {
      const graph = graphs.get(name);
      if (!graph || stored.has(name)) continue;
      const byId = new Map(graph.nodes.map((node) => [node.id, node]));
      const positions = new Map(graph.nodes.map((node, index) => [node.id, index]));
      const reuses: NonNullable<StoredSourceGraphEnvelope['reuses']> = [];
      for (const [index, node] of graph.nodes.entries()) {
        const contentId = contentIdOf(node);
        const parts = sourceTypeNodeParts(node, byId);
        parts.edges.forEach((edge, ordinal) => {
          const child = byId.get(edge.childId)!;
          if (!samePath(child.path, [...node.path!, sourceTypePathStep(edge.kind, edge.key)]))
            reuses.push([index, ordinal, positions.get(edge.childId)!]);
        });
        if (nodes.has(contentId)) continue;
        const { kind: _kind, typeText: _typeText, ...content } = parts.content;
        nodes.set(contentId, { kind: node.kind, typeText: node.typeText, contentJson: JSON.stringify(content) });
        edges.set(
          contentId,
          parts.edges.map((edge, ordinal) => ({
            ordinal,
            kind: edge.kind,
            key: edge.key,
            childId: contentIdOf(byId.get(edge.childId)!),
            occurrenceJson: edge.occurrence === null ? null : JSON.stringify(edge.occurrence),
          })),
        );
      }
      const root = byId.get(graph.rootId)!;
      const envelope: StoredSourceGraphEnvelope = {
        required: root.required,
        declaration: root.declarations[0]!,
        ...(graph.used ? { used: graph.used } : {}),
        coverage: graph.coverage,
        omittedCount: graph.omittedCount,
        ...(reuses.length ? { reuses } : {}),
      };
      stored.set(name, { rootId: contentIdOf(root), graphJson: JSON.stringify(envelope) });
    }
    if (stored.size) props.set(deriveComponentId(component.name, component.source), stored);
  }
  return { nodes, edges, props };
}

export function replaceSourceTypeGraphs(
  db: DatabaseSync,
  sessionId: string,
  graphs: PreparedSourceTypeGraphs | undefined,
): void {
  db.prepare('DELETE FROM type_edges WHERE session_id = ?').run(sessionId);
  db.prepare('DELETE FROM type_nodes WHERE session_id = ?').run(sessionId);
  if (!graphs) return;
  const insertNode = db.prepare(
    'INSERT INTO type_nodes (session_id, node_id, kind, type_text, content_json) VALUES (?, ?, ?, ?, ?)',
  );
  const insertEdge = db.prepare(
    `INSERT INTO type_edges (session_id, parent_id, ordinal, edge_kind, key, child_id, occurrence_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const [nodeId, row] of graphs.nodes) insertNode.run(sessionId, nodeId, row.kind, row.typeText, row.contentJson);
  for (const [parentId, rows] of graphs.edges)
    for (const row of rows)
      insertEdge.run(sessionId, parentId, row.ordinal, row.kind, row.key, row.childId, row.occurrenceJson);
}

const REACHABLE_SQL = `
WITH RECURSIVE reach(node_id) AS (
  SELECT ?
  UNION
  SELECT e.child_id FROM type_edges e JOIN reach r ON e.parent_id = r.node_id WHERE e.session_id = ?
)`;

function prepareLoad(db: DatabaseSync) {
  try {
    return {
      prop: db.prepare(
        'SELECT source_root_id, source_graph_json FROM raw_props WHERE session_id = ? AND component_id = ? AND name = ?',
      ),
      nodes: db.prepare(
        `${REACHABLE_SQL} SELECT n.node_id, n.kind, n.type_text, n.content_json FROM type_nodes n JOIN reach r ON n.node_id = r.node_id WHERE n.session_id = ?`,
      ),
      edges: db.prepare(
        `${REACHABLE_SQL} SELECT e.parent_id, e.edge_kind, e.key, e.child_id, e.occurrence_json FROM type_edges e JOIN reach r ON e.parent_id = r.node_id WHERE e.session_id = ? ORDER BY e.parent_id, e.ordinal`,
      ),
    };
  } catch (error) {
    throw new Error('Source type graphs were not stored for this session; re-run extraction', { cause: error });
  }
}

type StoredNodeContent = Omit<
  SourceTypeNode,
  'id' | 'keyPath' | 'path' | 'compilerIdentity' | 'kind' | 'typeText' | 'required'
> & { cycleDepth?: number };

type StoredEdge = { key: string; childId: string } & (
  | { kind: 'field'; occurrence: Omit<NonNullable<SourceTypeNode['fields']>[number], 'key' | 'nodeId' | 'path'> }
  | { kind: 'tuple'; occurrence: Omit<NonNullable<SourceTypeNode['tupleElements']>[number], 'nodeId'> }
  | { kind: 'union' | 'intersection' | 'item' | 'index'; occurrence: null }
);

interface Occurrence {
  path: SourceTypePathStep[];
  keyPath: string[];
  required: boolean;
  at: SourceFactLocation;
}

function childOccurrence(parent: Occurrence, edge: StoredEdge): Occurrence {
  const step = sourceTypePathStep(edge.kind, edge.key);
  const required =
    edge.kind === 'field'
      ? edge.occurrence.required
      : edge.kind === 'tuple'
        ? !edge.occurrence.optional
        : edge.kind === 'union' || edge.kind === 'intersection'
          ? parent.required
          : edge.kind === 'item';
  return {
    path: [...parent.path, step],
    keyPath: childSourceKeyPath(parent.keyPath, step.kind, step.key),
    required,
    at: (edge.kind === 'field' && edge.occurrence.declarations?.[0]) || parent.at,
  };
}

function attachChild(node: SourceTypeNode, edge: StoredEdge, childId: string): void {
  if (edge.kind === 'field')
    node.fields!.push({
      key: edge.key,
      path: [...node.path!, { kind: 'field', key: edge.key }],
      nodeId: childId,
      ...edge.occurrence,
    });
  else if (edge.kind === 'union' || edge.kind === 'intersection') node.alternatives!.push(childId);
  else if (edge.kind === 'index') node.indexSignatures!.push({ keyType: edge.key, valueNodeId: childId });
  else {
    node.items!.push(childId);
    if (edge.kind === 'tuple') node.tupleElements!.push({ nodeId: childId, ...edge.occurrence });
  }
}

export function loadPropSourceGraph(
  db: DatabaseSync,
  sessionId: string,
  componentId: string,
  name: string,
): SourceTypeGraph | undefined {
  const statements = prepareLoad(db);
  const prop = statements.prop.get(sessionId, componentId, name) as
    | { source_root_id: string | null; source_graph_json: string | null }
    | undefined;
  if (!prop?.source_root_id || !prop.source_graph_json) return undefined;
  const envelope = JSON.parse(prop.source_graph_json) as StoredSourceGraphEnvelope;
  const rows = new Map(
    (
      statements.nodes.all(prop.source_root_id, sessionId, sessionId) as Array<{
        node_id: string;
        kind: string;
        type_text: string;
        content_json: string;
      }>
    ).map((row) => [row.node_id, row]),
  );
  const edges = new Map<string, StoredEdge[]>();
  for (const row of statements.edges.all(prop.source_root_id, sessionId, sessionId) as Array<{
    parent_id: string;
    edge_kind: SourceTypeEdgeKind;
    key: string;
    child_id: string;
    occurrence_json: string | null;
  }>) {
    const edge = {
      kind: row.edge_kind,
      key: row.key,
      childId: row.child_id,
      occurrence: row.occurrence_json === null ? null : JSON.parse(row.occurrence_json),
    } as StoredEdge;
    const list = edges.get(row.parent_id);
    if (list) list.push(edge);
    else edges.set(row.parent_id, [edge]);
  }
  const reuses = new Map(envelope.reuses?.map(([parent, ordinal, node]) => [`${parent}:${ordinal}`, node]));
  const nodes: SourceTypeNode[] = [];
  const ancestors: SourceTypeNode[] = [];
  let edgeCount = 0;
  const visit = (contentId: string, occurrence: Occurrence): SourceTypeNode => {
    const row = rows.get(contentId);
    if (!row) throw new Error('Stored source type graph is incomplete; re-run extraction');
    const { cycleDepth, declarations, ...content } = JSON.parse(row.content_json) as StoredNodeContent;
    const node: SourceTypeNode = {
      id: sourceTypeOccurrenceId(contentId, occurrence.path),
      keyPath: occurrence.keyPath,
      path: occurrence.path,
      compilerIdentity: { typeId: contentId },
      kind: row.kind,
      typeText: row.type_text,
      required: occurrence.required,
      ...content,
      declarations: [occurrence.at, ...declarations],
    };
    const index = nodes.push(node) - 1;
    if (cycleDepth !== undefined) {
      node.alternatives = [ancestors[ancestors.length - cycleDepth]!.id];
      edgeCount++;
    }
    ancestors.push(node);
    (edges.get(contentId) ?? []).forEach((edge, ordinal) => {
      const reused = reuses.get(`${index}:${ordinal}`);
      const child = reused === undefined ? visit(edge.childId, childOccurrence(occurrence, edge)) : nodes[reused]!;
      attachChild(node, edge, child.id);
      edgeCount++;
    });
    ancestors.pop();
    return node;
  };
  const root = visit(prop.source_root_id, {
    path: [{ kind: 'field', key: name }],
    keyPath: [name],
    required: envelope.required,
    at: envelope.declaration,
  });
  return {
    schemaVersion: 1,
    ...(envelope.used ? { used: envelope.used } : {}),
    limitations: [...SOURCE_GRAPH_LIMITATIONS],
    rootId: root.id,
    nodes,
    coverage: envelope.coverage,
    limits: { ...SOURCE_GRAPH_LIMITS },
    omittedCount: envelope.omittedCount,
    resources: { nodes: nodes.length, edges: edgeCount },
  };
}
