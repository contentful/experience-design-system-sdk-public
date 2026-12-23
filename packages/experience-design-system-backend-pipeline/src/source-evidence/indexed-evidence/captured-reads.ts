import type { DatabaseSync } from 'node:sqlite';
import type { CapturedSourceReader } from '../../persistence/src/session/repositories/source-evidence-store/reader.js';
import {
  loadSourceGraphFromRow,
  PROP_SOURCE_GRAPH_COLUMNS,
  type PropSourceGraphRow,
} from '../../persistence/src/session/repositories/source-type-graphs.js';
import {
  expandRepresentationCandidates,
  type StoredRepresentationCandidates,
  type StoredSourceDefaults,
} from '../../persistence/src/session/repositories/representation-candidates.js';

const SNIPPET_LINES = 40;
const SNIPPET_CODE_UNITS = 16384;

export function readPropCandidates(
  db: DatabaseSync,
  sessionId: string,
  reader: CapturedSourceReader,
  componentId: string,
  name: string,
): Candidates {
  const row = db
    .prepare(
      `SELECT representation_candidates_json, source_defaults_json, ${PROP_SOURCE_GRAPH_COLUMNS} FROM raw_props WHERE session_id = ? AND component_id = ? AND name = ?`,
    )
    .get(sessionId, componentId, name) as
    | (PropSourceGraphRow & { representation_candidates_json: string | null; source_defaults_json: string | null })
    | undefined;
  if (!row) throw new Error('Expected one exact source input');
  if (row.representation_candidates_json === null && row.source_root_id === null)
    throw new Error(
      'Source graph unavailable for this input; re-run extraction if this session predates stored source graphs',
    );
  const graph =
    row.representation_candidates_json === null
      ? undefined
      : loadSourceGraphFromRow(db, sessionId, row, {
          fileById: (fileId) => reader.fileById(fileId),
          bindLocation: (location) => reader.bindLocation(location),
        });
  if (!graph) throw new Error('Representation candidates were not stored for this input; re-run extraction');
  return expandRepresentationCandidates(
    JSON.parse(row.representation_candidates_json!) as StoredRepresentationCandidates,
    row.source_defaults_json === null ? null : (JSON.parse(row.source_defaults_json) as StoredSourceDefaults),
    componentId,
    name,
    graph,
  );
}

type Candidates = ReturnType<typeof expandRepresentationCandidates>;
type GraphNode = NonNullable<Candidates['logicalGraph']>['nodes'][number];
type Declaration = NonNullable<GraphNode['declarations']>[number];

const declarationEntry = ({
  fileId: _fileId,
  textHash: _textHash,
  startOffset: _startOffset,
  endOffset: _endOffset,
  ...declaration
}: Declaration) => declaration;

function slimNode({
  compilerIdentity: _compilerIdentity,
  sourceNodeId: _sourceNodeId,
  nullabilityProvenance: _nullabilityProvenance,
  occurrenceReadonly: _occurrenceReadonly,
  intrinsicReadonly: _intrinsicReadonly,
  keyPath: _keyPath,
  declarations,
  fields,
  domain: { provenance: _provenance, ...domain },
  ...node
}: GraphNode) {
  return {
    ...node,
    domain,
    ...(fields ? { fields: fields.map(({ declarations: _declarations, ...field }) => field) } : {}),
    ...(declarations ? { declarations: declarations.map(declarationEntry) } : {}),
  };
}

export function slimCandidates({ selectedCandidateId, candidates, logicalGraph, diagnostics }: Candidates): unknown {
  return {
    selectedCandidateId,
    candidates: candidates.map(({ strategy }) => ({ strategy })),
    ...(logicalGraph ? { logicalGraph: { ...logicalGraph, nodes: logicalGraph.nodes.map(slimNode) } } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
  };
}

export function readStoryPropEvidence(
  reader: CapturedSourceReader,
  componentId: string,
  name: string,
  offset: number,
  limit: number,
) {
  const page = reader.storyPropEvidence(componentId, name, offset, limit);
  return {
    ...page,
    entries: page.entries.map((entry) => {
      const values = entry.entry === 'story' ? entry.args : entry.props;
      return {
        evidenceOrdinal: entry.evidenceOrdinal,
        entry: entry.entry,
        path: entry.path,
        title: entry.title,
        story: entry.entry === 'story' ? entry.exportName : entry.story,
        line: entry.line,
        value: (values as Record<string, unknown> | undefined)?.[name],
      };
    }),
  };
}

export function readEvidenceLocation(reader: CapturedSourceReader, ordinal: number) {
  const row = reader.evidenceAt(ordinal);
  const location = (
    row.locationRef
      ? reader.readBoundedRecord(row.locationRef, 65536)
      : row.kind === 'usage'
        ? row.payload
        : { fileId: null, canonicalPath: row.payload.path, startLine: row.payload.line, endLine: row.payload.line }
  ) as { fileId?: string | null; canonicalPath?: string | null; startLine?: number | null; endLine?: number | null };
  const file = (location.fileId ? reader.fileById(location.fileId) : undefined) ?? row.file;
  const start = location.startLine ?? undefined;
  const result = {
    evidenceOrdinal: ordinal,
    evidenceKind: row.kind,
    path: file?.displayPath ?? location.canonicalPath ?? null,
    startLine: start ?? null,
    endLine: location.endLine ?? start ?? null,
    location,
  };
  if (!file || start === undefined || file.kind === 'unavailable')
    return { ...result, snippet: { status: 'unavailable' } };
  const last = Math.min(Math.max(location.endLine ?? start, start), start + SNIPPET_LINES - 1);
  const lines = reader.readLines(file, start, last, SNIPPET_CODE_UNITS);
  return {
    ...result,
    snippet: {
      startLine: start,
      endLine: last,
      text: lines.ranges.map((range) => range.text).join('\n'),
      truncated: lines.nextLine !== null,
    },
  };
}
