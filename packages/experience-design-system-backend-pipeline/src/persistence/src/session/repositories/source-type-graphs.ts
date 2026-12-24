import { createHash } from 'node:crypto';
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
  TYPESCRIPT_LIB,
  childSourceKeyPath,
  typescriptLibDirectory,
  sourceTypeNodeParts,
  sourceTypeOccurrenceId,
  sourceTypePathStep,
  type SourceTypeEdgeKind,
  type SourceTypePathStep,
} from '../../../../steps/extraction/src/candidates/source-type-identity.js';
import { createCapturedLocationBinder, type CapturedLocationBinder } from './captured-file-lookup.js';
import type { SourceCapture } from '../../../../steps/extraction/source-evidence/types.js';
import { deriveComponentId } from '../helpers/components/derive-component-id.js';

export const SOURCE_TYPE_GRAPH_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS type_files (
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  file_key        TEXT NOT NULL,
  canonical_path  TEXT,
  text_hash       TEXT,
  PRIMARY KEY (session_id, file_key)
) WITHOUT ROWID;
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

type StoredLocation = Pick<SourceFactLocation, 'startLine' | 'endLine' | 'startOffset' | 'endOffset'> &
  ({ fileId: string } | { fileKey: string });

type Reuse = [parentId: string, ordinal: number, childId: string];

interface TypeNodeRow {
  nodeId: string;
  kind: string;
  typeText: string;
  contentJson: string;
}

interface TypeEdgeRow {
  parentId: string;
  ordinal: number;
  kind: SourceTypeEdgeKind;
  key: string;
  childId: string;
  occurrenceJson: string | null;
}

export interface StoredPropSourceGraph {
  rootId: string;
  required: boolean;
  fileId: string | null;
  startOffset: number | null;
  endOffset: number | null;
  locationJson: string | null;
  reusesJson: string | null;
}

export interface PreparedSourceTypeGraphs {
  files: ReadonlyArray<{ fileKey: string; canonicalPath: string | null; textHash: string | null }>;
  nodes: readonly TypeNodeRow[];
  edges: readonly TypeEdgeRow[];
  props: ReadonlyMap<string, ReadonlyMap<string, StoredPropSourceGraph>>;
}

export interface SourceTypeGraphFiles {
  fileById(fileId: string): { canonicalPath: string; textHash: string | null } | undefined;
  bindLocation: CapturedLocationBinder;
}

export function boundGraphFiles(reader: SourceTypeGraphFiles): SourceTypeGraphFiles {
  return { fileById: (fileId) => reader.fileById(fileId), bindLocation: (location) => reader.bindLocation(location) };
}

export function capturedSourceTypeGraphFiles(files: SourceCapture['files']): SourceTypeGraphFiles {
  const byId = new Map(files.map((file) => [file.fileId, file]));
  return { fileById: (fileId) => byId.get(fileId), bindLocation: createCapturedLocationBinder(files) };
}

const capturedLocation = (
  bindLocation: CapturedLocationBinder,
  location: Pick<
    SourceFactLocation,
    'canonicalPath' | 'textHash' | 'startLine' | 'endLine' | 'startOffset' | 'endOffset'
  >,
): SourceFactLocation =>
  bindLocation({
    fileId: null,
    canonicalPath: location.canonicalPath,
    textHash: location.textHash,
    startLine: location.startLine,
    endLine: location.endLine,
    startOffset: location.startOffset ?? null,
    endOffset: location.endOffset ?? null,
    binding: 'unverified',
  });

export function bindSourceTypeGraph(graph: SourceTypeGraph, bindLocation: CapturedLocationBinder): SourceTypeGraph {
  const bind = (location: SourceFactLocation) => capturedLocation(bindLocation, location);
  return {
    ...graph,
    nodes: graph.nodes.map((node) => ({
      ...node,
      declarations: node.declarations.map(bind),
      ...(node.renderContract
        ? { renderContract: { ...node.renderContract, declaration: bind(node.renderContract.declaration) } }
        : {}),
      ...(node.fields
        ? {
            fields: node.fields.map((field) =>
              field.declarations ? { ...field, declarations: field.declarations.map(bind) } : field,
            ),
          }
        : {}),
    })),
  };
}

const contentIdOf = (node: SourceTypeNode): string => {
  const id = node.compilerIdentity?.typeId;
  if (!id) throw new Error('Source type node has no content identity');
  return id;
};

const samePath = (left: readonly SourceTypePathStep[] | undefined, right: readonly SourceTypePathStep[]): boolean =>
  left?.length === right.length &&
  left.every((step, index) => step.kind === right[index]!.kind && step.key === right[index]!.key);

const byKey =
  <T>(key: (row: T) => string) =>
  (left: T, right: T) =>
    key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0;

const UNSTORED_NODE_KEYS = [
  'kind',
  'typeText',
  'nullable',
  'undefinable',
  'nullabilityProvenance',
  'discriminatorKeys',
];

export function prepareSourceTypeGraphs(
  components: readonly RawComponentDefinition[],
  bindLocation: CapturedLocationBinder,
): PreparedSourceTypeGraphs {
  const files = new Map<string, PreparedSourceTypeGraphs['files'][number]>();
  const nodes = new Map<string, TypeNodeRow>();
  const edges: TypeEdgeRow[] = [];
  const props = new Map<string, Map<string, StoredPropSourceGraph>>();
  const lib = typescriptLibDirectory();
  const storedLocation = (location: SourceFactLocation): StoredLocation => {
    const bound = bindLocation(location);
    const range = {
      startLine: location.startLine,
      endLine: location.endLine,
      startOffset: location.startOffset ?? null,
      endOffset: location.endOffset ?? null,
    };
    if (bound.binding === 'verified' && bound.fileId) return { fileId: bound.fileId, ...range };
    const canonicalPath =
      lib && location.canonicalPath?.startsWith(lib)
        ? TYPESCRIPT_LIB + location.canonicalPath.slice(lib.length)
        : location.canonicalPath;
    const fileKey = createHash('sha256')
      .update(JSON.stringify([canonicalPath, location.textHash]))
      .digest('hex')
      .slice(0, 16);
    files.set(fileKey, { fileKey, canonicalPath, textHash: location.textHash });
    return { fileKey, ...range };
  };
  const storedLocations = (locations: readonly SourceFactLocation[] | undefined) => locations?.map(storedLocation);
  for (const component of components) {
    const graphs = new Map<string, SourceTypeGraph>();
    for (const candidate of component.sourceCandidates ?? [])
      if (!graphs.has(candidate.name) && candidate.facts?.sourceGraph)
        graphs.set(candidate.name, candidate.facts.sourceGraph);
    const stored = new Map<string, StoredPropSourceGraph>();
    for (const prop of component.props) {
      const graph = graphs.get(prop.name);
      if (!graph || stored.has(prop.name)) continue;
      const byId = new Map(graph.nodes.map((node) => [node.id, node]));
      const root = byId.get(graph.rootId)!;
      const at = root.declarations[0]!;
      const rootAt = storedLocation(at);
      const derivable =
        'fileId' in rootAt &&
        at.startLine === (prop.sourceStartLine ?? null) &&
        at.endLine === (prop.sourceEndLine ?? null);
      const reuses: Reuse[] = [];
      for (const node of graph.nodes) {
        const contentId = contentIdOf(node);
        const parts = sourceTypeNodeParts(node, byId);
        parts.edges.forEach((edge, ordinal) => {
          const child = byId.get(edge.childId)!;
          if (!samePath(child.path, [...node.path!, sourceTypePathStep(edge.kind, edge.key)]))
            reuses.push([node.id, ordinal, child.id]);
        });
        if (nodes.has(contentId)) continue;
        const content = Object.fromEntries(
          Object.entries(parts.content).filter(([key]) => !UNSTORED_NODE_KEYS.includes(key)),
        );
        content.declarations = storedLocations(node.declarations.slice(1));
        if (node.renderContract)
          content.renderContract = {
            ...node.renderContract,
            declaration: storedLocation(node.renderContract.declaration),
          };
        nodes.set(contentId, {
          nodeId: contentId,
          kind: node.kind,
          typeText: node.typeText,
          contentJson: JSON.stringify(content),
        });
        parts.edges.forEach((edge, ordinal) => {
          const occurrence =
            edge.kind === 'field' && edge.occurrence?.declarations
              ? {
                  ...edge.occurrence,
                  declarations: storedLocations(edge.occurrence.declarations as SourceFactLocation[]),
                }
              : edge.occurrence;
          edges.push({
            parentId: contentId,
            ordinal,
            kind: edge.kind,
            key: edge.key,
            childId: contentIdOf(byId.get(edge.childId)!),
            occurrenceJson: occurrence === null ? null : JSON.stringify(occurrence),
          });
        });
      }
      stored.set(prop.name, {
        rootId: contentIdOf(root),
        required: root.required,
        fileId: derivable ? rootAt.fileId : null,
        startOffset: derivable ? (rootAt.startOffset ?? null) : null,
        endOffset: derivable ? (rootAt.endOffset ?? null) : null,
        locationJson: derivable ? null : JSON.stringify(rootAt),
        reusesJson: reuses.length ? JSON.stringify(reuses) : null,
      });
    }
    if (stored.size) props.set(deriveComponentId(component.name, component.source), stored);
  }
  return {
    files: [...files.values()].sort(byKey((row) => row.fileKey)),
    nodes: [...nodes.values()].sort(byKey((row) => row.nodeId)),
    edges: edges.sort(
      (left, right) => byKey<TypeEdgeRow>((row) => row.parentId)(left, right) || left.ordinal - right.ordinal,
    ),
    props,
  };
}

export function replaceSourceTypeGraphs(
  db: DatabaseSync,
  sessionId: string,
  graphs: PreparedSourceTypeGraphs | undefined,
): void {
  db.prepare('DELETE FROM type_edges WHERE session_id = ?').run(sessionId);
  db.prepare('DELETE FROM type_nodes WHERE session_id = ?').run(sessionId);
  db.prepare('DELETE FROM type_files WHERE session_id = ?').run(sessionId);
  if (!graphs) return;
  const insertFile = db.prepare(
    'INSERT INTO type_files (session_id, file_key, canonical_path, text_hash) VALUES (?, ?, ?, ?)',
  );
  const insertNode = db.prepare(
    'INSERT INTO type_nodes (session_id, node_id, kind, type_text, content_json) VALUES (?, ?, ?, ?, ?)',
  );
  const insertEdge = db.prepare(
    `INSERT INTO type_edges (session_id, parent_id, ordinal, edge_kind, key, child_id, occurrence_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of graphs.files) insertFile.run(sessionId, row.fileKey, row.canonicalPath, row.textHash);
  for (const row of graphs.nodes) insertNode.run(sessionId, row.nodeId, row.kind, row.typeText, row.contentJson);
  for (const row of graphs.edges)
    insertEdge.run(sessionId, row.parentId, row.ordinal, row.kind, row.key, row.childId, row.occurrenceJson);
}

const REACHABLE_SQL = `
WITH RECURSIVE reach(node_id) AS (
  SELECT ?
  UNION
  SELECT e.child_id FROM type_edges e JOIN reach r ON e.parent_id = r.node_id WHERE e.session_id = ?
)`;

export const PROP_SOURCE_GRAPH_COLUMNS =
  'name, source_root_id, source_required, source_file_id, source_start_offset, source_end_offset, source_location_json, source_reuses_json, source_start_line, source_end_line';

export interface PropSourceGraphRow {
  name: string;
  source_root_id: string | null;
  source_required: number | null;
  source_file_id: string | null;
  source_start_offset: number | null;
  source_end_offset: number | null;
  source_location_json: string | null;
  source_reuses_json: string | null;
  source_start_line: number | null;
  source_end_line: number | null;
}

type LoadStatements = ReturnType<typeof prepareLoad>;
const loadStatements = new WeakMap<DatabaseSync, LoadStatements>();

function prepareLoad(db: DatabaseSync) {
  try {
    return {
      prop: db.prepare(
        `SELECT ${PROP_SOURCE_GRAPH_COLUMNS} FROM raw_props WHERE session_id = ? AND component_id = ? AND name = ?`,
      ),
      files: db.prepare('SELECT file_key, canonical_path, text_hash FROM type_files WHERE session_id = ?'),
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

function cachedLoad(db: DatabaseSync): LoadStatements {
  let statements = loadStatements.get(db);
  if (!statements) {
    statements = prepareLoad(db);
    loadStatements.set(db, statements);
  }
  return statements;
}

type StoredNodeContent = Omit<
  SourceTypeNode,
  | 'id'
  | 'keyPath'
  | 'path'
  | 'compilerIdentity'
  | 'kind'
  | 'typeText'
  | 'required'
  | 'declarations'
  | 'renderContract'
  | 'nullable'
  | 'undefinable'
  | 'nullabilityProvenance'
  | 'discriminatorKeys'
> & {
  cycleDepth?: number;
  declarations: StoredLocation[];
  renderContract?: Omit<NonNullable<SourceTypeNode['renderContract']>, 'declaration'> & { declaration: StoredLocation };
};

type FieldOccurrence = Omit<NonNullable<SourceTypeNode['fields']>[number], 'key' | 'nodeId' | 'path'>;

type StoredEdge = { key: string; childId: string } & (
  | { kind: 'field'; occurrence: Omit<FieldOccurrence, 'declarations'> & { declarations?: StoredLocation[] } }
  | { kind: 'tuple'; occurrence: Omit<NonNullable<SourceTypeNode['tupleElements']>[number], 'nodeId'> }
  | { kind: 'union' | 'intersection' | 'item' | 'index'; occurrence: null }
);

type LoadedEdge = { key: string; childId: string } & (
  | { kind: 'field'; occurrence: FieldOccurrence }
  | { kind: 'tuple'; occurrence: Omit<NonNullable<SourceTypeNode['tupleElements']>[number], 'nodeId'> }
  | { kind: 'union' | 'intersection' | 'item' | 'index'; occurrence: null }
);

interface Occurrence {
  path: SourceTypePathStep[];
  keyPath: string[];
  required: boolean;
  at: SourceFactLocation;
}

function childOccurrence(parent: Occurrence, edge: LoadedEdge): Occurrence {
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

function attachChild(node: SourceTypeNode, edge: LoadedEdge, childId: string): void {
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

function derivedNodeFacts(
  content: Pick<SourceTypeNode, 'nullability' | 'discriminator'>,
): Pick<SourceTypeNode, 'nullable' | 'undefinable' | 'nullabilityProvenance' | 'discriminatorKeys'> {
  const nullability = content.nullability;
  return {
    ...(nullability && nullability.null.state !== 'unknown' ? { nullable: nullability.null.state === 'present' } : {}),
    ...(nullability && nullability.undefined.state !== 'unknown'
      ? { undefinable: nullability.undefined.state === 'present' }
      : {}),
    ...(nullability
      ? {
          nullabilityProvenance:
            nullability.null.source === nullability.undefined.source ? nullability.null.source : 'unknown',
        }
      : {}),
    ...(content.discriminator ? { discriminatorKeys: content.discriminator.keys } : {}),
  };
}

const INCOMPLETE = 'Stored source type graph is incomplete; re-run extraction';

export function loadPropSourceGraph(
  db: DatabaseSync,
  sessionId: string,
  componentId: string,
  name: string,
  files: SourceTypeGraphFiles,
): SourceTypeGraph | undefined {
  const prop = cachedLoad(db).prop.get(sessionId, componentId, name) as PropSourceGraphRow | undefined;
  return prop && loadSourceGraphFromRow(db, sessionId, prop, files);
}

export function loadSourceGraphFromRow(
  db: DatabaseSync,
  sessionId: string,
  prop: PropSourceGraphRow,
  files: SourceTypeGraphFiles,
): SourceTypeGraph | undefined {
  const statements = cachedLoad(db);
  const name = prop.name;
  if (!prop.source_root_id) return undefined;
  const typeFiles = new Map(
    (
      statements.files.all(sessionId) as Array<{
        file_key: string;
        canonical_path: string | null;
        text_hash: string | null;
      }>
    ).map((row) => [row.file_key, row]),
  );
  const lib = typescriptLibDirectory();
  const location = ({ startLine, endLine, startOffset, endOffset, ...file }: StoredLocation): SourceFactLocation => {
    let canonicalPath: string | null;
    let textHash: string | null;
    if ('fileId' in file) {
      const captured = files.fileById(file.fileId);
      if (!captured) throw new Error(INCOMPLETE);
      ({ canonicalPath, textHash } = captured);
    } else {
      const row = typeFiles.get(file.fileKey);
      if (!row) throw new Error(INCOMPLETE);
      canonicalPath =
        lib && row.canonical_path?.startsWith(TYPESCRIPT_LIB)
          ? lib + row.canonical_path.slice(TYPESCRIPT_LIB.length)
          : row.canonical_path;
      textHash = row.text_hash;
    }
    return capturedLocation(files.bindLocation, {
      canonicalPath,
      textHash,
      startLine,
      endLine,
      startOffset,
      endOffset,
    });
  };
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
  const edges = new Map<string, LoadedEdge[]>();
  for (const row of statements.edges.all(prop.source_root_id, sessionId, sessionId) as Array<{
    parent_id: string;
    edge_kind: SourceTypeEdgeKind;
    key: string;
    child_id: string;
    occurrence_json: string | null;
  }>) {
    const stored = {
      kind: row.edge_kind,
      key: row.key,
      childId: row.child_id,
      occurrence: row.occurrence_json === null ? null : JSON.parse(row.occurrence_json),
    } as StoredEdge;
    const edge = (
      stored.kind === 'field' && stored.occurrence.declarations
        ? {
            ...stored,
            occurrence: { ...stored.occurrence, declarations: stored.occurrence.declarations.map(location) },
          }
        : stored
    ) as LoadedEdge;
    const list = edges.get(row.parent_id);
    if (list) list.push(edge);
    else edges.set(row.parent_id, [edge]);
  }
  const reuses = new Map(
    (prop.source_reuses_json ? (JSON.parse(prop.source_reuses_json) as Reuse[]) : []).map(
      ([parent, ordinal, child]) => [`${parent}:${ordinal}`, child],
    ),
  );
  const nodes: SourceTypeNode[] = [];
  const ancestors: SourceTypeNode[] = [];
  let edgeCount = 0;
  let omittedCount = 0;
  const visit = (contentId: string, occurrence: Occurrence): SourceTypeNode => {
    const row = rows.get(contentId);
    if (!row) throw new Error(INCOMPLETE);
    const { cycleDepth, declarations, renderContract, ...content } = JSON.parse(row.content_json) as StoredNodeContent;
    const node: SourceTypeNode = {
      id: sourceTypeOccurrenceId(contentId, occurrence.path),
      keyPath: occurrence.keyPath,
      path: occurrence.path,
      compilerIdentity: { typeId: contentId },
      kind: row.kind,
      typeText: row.type_text,
      required: occurrence.required,
      ...content,
      ...derivedNodeFacts(content),
      ...(renderContract
        ? { renderContract: { ...renderContract, declaration: location(renderContract.declaration) } }
        : {}),
      declarations: [occurrence.at, ...declarations.map(location)],
    };
    nodes.push(node);
    omittedCount += node.omitted ?? 0;
    if (cycleDepth !== undefined) {
      node.alternatives = [ancestors[ancestors.length - cycleDepth]!.id];
      edgeCount++;
    }
    ancestors.push(node);
    (edges.get(contentId) ?? []).forEach((edge, ordinal) => {
      const childId = reuses.get(`${node.id}:${ordinal}`) ?? visit(edge.childId, childOccurrence(occurrence, edge)).id;
      attachChild(node, edge, childId);
      edgeCount++;
    });
    ancestors.pop();
    return node;
  };
  const root = visit(prop.source_root_id, {
    path: [{ kind: 'field', key: name }],
    keyPath: [name],
    required: prop.source_required === 1,
    at: location(
      prop.source_location_json
        ? (JSON.parse(prop.source_location_json) as StoredLocation)
        : {
            fileId: prop.source_file_id!,
            startLine: prop.source_start_line,
            endLine: prop.source_end_line,
            startOffset: prop.source_start_offset,
            endOffset: prop.source_end_offset,
          },
    ),
  });
  const ids = new Set(nodes.map((node) => node.id));
  for (const child of reuses.values()) if (!ids.has(child)) throw new Error(INCOMPLETE);
  return {
    schemaVersion: 1,
    limitations: [...SOURCE_GRAPH_LIMITATIONS],
    rootId: root.id,
    nodes,
    coverage: nodes.some((node) => node.coverage === 'partial') ? 'partial' : 'complete-within-declared-bound',
    limits: { ...SOURCE_GRAPH_LIMITS },
    omittedCount,
    resources: { nodes: nodes.length, edges: edgeCount },
  };
}
