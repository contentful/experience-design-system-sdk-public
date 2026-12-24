import { DatabaseSync } from 'node:sqlite';
import {
  openCapturedSource,
  type CapturedSourceReader,
} from '../../persistence/src/session/repositories/source-evidence-store/reader.js';
import type {
  CapturedFileHandle,
  CapturedPage,
} from '../../persistence/src/session/repositories/source-evidence-store/types.js';
import { unnamedModelInputs } from '../../persistence/src/session/repositories/model-selections.js';
import { exportKeySql } from '../../persistence/src/session/repositories/remote-bindings.js';
import { canonicalSourceFactPath } from '../../steps/extraction/src/candidates/bind-source-candidates.js';
import { readOmissionProof } from '../../steps/extraction/src/types/omission-proof.js';
import {
  readEvidenceLocation,
  readPropCandidates,
  readPropModel,
  readStoryPropEvidence,
  slimCandidates,
} from './captured-reads.js';
import { IndexedEvidenceReader } from './read.js';
import { RemoteReader } from './remote-reader.js';
import { allowedValuesByProp, closest, compact, componentLinks, paged, sqlPage, type Row } from './session-rows.js';
import { walkLineage, type ComponentTree, type LineageLink } from './lineage.js';
import type { TreeDirection } from './types.js';
import {
  checkGenerationDraft,
  type GenerationDraftCheck,
} from '../../orchestrators/run-generate-components-session/helpers/apply-generation-reply.js';

const TREE_EDGE_CAP = 1000;
const STORE_PAGE = 100;
export const SOURCE_PAGE_CODE_UNITS = 32768;
const OWN_FILE_ROLES = ['definition', 'supplied-source'];
const COMPONENT_COLUMNS = `name, source, framework, description, extraction_confidence, needs_review, reject_reason,
  (SELECT b.remote_component_id FROM remote_bindings b
    WHERE b.session_id = raw_components.session_id AND b.component_id = raw_components.component_id) AS remote`;
const PROP_COLUMNS = `name, type, required, category, default_value, description, token_reference, source_shape,
  omission_proof_json, source_start_line, source_end_line, source_file_id,
  EXISTS (SELECT 1 FROM json_each(representation_candidates_json, '$.candidates')
    WHERE json_extract(value, '$.strategy') = 'component-model') AS model,
  json_extract(source_defaults_json, '$.state') AS default_state,
  json_extract(source_defaults_json, '$.reason') AS default_reason`;
const OMISSIONS_FROM = 'FROM raw_props WHERE session_id = ? AND component_id = ? AND omission_proof_json IS NOT NULL';

const readablePointer = (pointer: unknown): unknown =>
  typeof pointer === 'string' && /^[a-f0-9]{64}$/.test(pointer) ? `@${pointer}` : pointer;

const fileEntry = (file: CapturedFileHandle) => ({
  path: file.canonicalPath,
  pointer: `@${file.recordId}`,
  ...(file.kind === 'full' ? {} : { coverage: file.kind }),
});

const FINDINGS_SQL = (alias: string) =>
  `(${alias}.status = 'generated' AND ${alias}.cdf_schema IS NULL AND (:since IS NULL OR ${alias}.extracted_at >= :since))`;
const PENDING_SQL = (alias: string) =>
  `(:since IS NOT NULL AND ${alias}.status = 'generated' AND ${alias}.cdf_schema IS NULL AND (${alias}.extracted_at IS NULL OR ${alias}.extracted_at < :since))`;

export interface FindingsRun {
  since: string | null;
  waits: boolean;
}

export function componentFindings(
  db: DatabaseSync,
  sessionId: string,
  id: string,
  { since, waits }: FindingsRun,
): unknown {
  const row = db
    .prepare(
      `SELECT status, ${FINDINGS_SQL('c')} AS findings, ${PENDING_SQL('c')} AS pending, description,
        component_description_rationale AS description_rationale, props_rationale, slots_rationale
      FROM raw_components c WHERE session_id = :session AND component_id = :id`,
    )
    .get({ session: sessionId, id, since }) as Row | undefined;
  if (!row) return undefined;
  if (row.pending === 1)
    return {
      id,
      findings: false,
      pending: true,
      ...(waits ? { next: `End your turn with {"wait":"${id}"} if you need its decisions.` } : {}),
    };
  if (row.findings !== 1) return { id, status: row.status, findings: false };
  const values = allowedValuesByProp(db, sessionId, id);
  const props = (
    db
      .prepare(
        `SELECT name, cdf_type, cdf_category, cdf_token_kind, cdf_structure AS cdf_structure_json, required, description,
          rationale FROM raw_props WHERE session_id = ? AND component_id = ? ORDER BY position`,
      )
      .all(sessionId, id) as Row[]
  ).map((prop) => ({
    ...compact(prop),
    required: prop.required === 1,
    ...(values.has(String(prop.name)) ? { values: values.get(String(prop.name)) } : {}),
  }));
  const slots = (
    db
      .prepare(
        'SELECT name, required, description, rationale FROM raw_slots WHERE session_id = ? AND component_id = ? ORDER BY position',
      )
      .all(sessionId, id) as Row[]
  ).map((slot) => ({ ...compact(slot), required: slot.required === 1 }));
  const links = componentLinks(db, sessionId, id)
    .filter((link) => link.decided_by === 'generate')
    .map(({ decided_by: _decidedBy, ...link }) => compact({ ...link, slot_name: link.slot_name || null }));
  const rationale = compact({
    description: row.description_rationale,
    props: row.props_rationale,
    slots: row.slots_rationale,
  });
  return {
    id,
    status: row.status,
    findings: true,
    ...(row.description === null ? {} : { description: row.description }),
    ...(Object.keys(rationale).length ? { rationale } : {}),
    props,
    slots,
    links,
  };
}

interface PropRow {
  source_shape: string | null;
  omission_proof_json: string | null;
  source_start_line: number | null;
  source_end_line: number | null;
  source_file_id: string | null;
  model: number;
  default_state: string | null;
  default_reason: string | null;
  [column: string]: unknown;
}

const TREE_SQL = `
WITH RECURSIVE
down(node) AS (
  SELECT :id WHERE :down
  UNION
  SELECT l.child_id FROM down d JOIN component_links l ON l.session_id = :session AND l.parent_id = d.node
),
up(node) AS (
  SELECT :id WHERE :up
  UNION
  SELECT l.parent_id FROM up u JOIN component_links l ON l.session_id = :session AND l.child_id = u.node
),
nodes(node) AS (SELECT :id UNION SELECT node FROM down UNION SELECT node FROM up)
SELECT 'node' AS direction, n.node, NULL AS parent_id, NULL AS kind, NULL AS slot_name, NULL AS child_id,
  c.component_id IS NOT NULL AS known, COALESCE(rc.name, r.name) AS name,
  (SELECT count(*) FROM component_signals s
    WHERE s.session_id = :session AND s.component_id = n.node AND s.resolved_by IS NULL) AS open_signals,
  ${FINDINGS_SQL('rc')} AS findings
FROM nodes n
LEFT JOIN components c ON c.session_id = :session AND c.component_id = n.node
LEFT JOIN raw_components rc ON rc.session_id = :session AND rc.component_id = n.node
LEFT JOIN remote_components r ON r.session_id = :session AND r.component_id = n.node
UNION ALL
SELECT 'down', NULL, parent_id, kind, slot_name, child_id, NULL, NULL, NULL, NULL FROM component_links
WHERE session_id = :session AND parent_id IN (SELECT node FROM down)
UNION ALL
SELECT 'up', NULL, parent_id, kind, slot_name, child_id, NULL, NULL, NULL, NULL FROM component_links
WHERE session_id = :session AND child_id IN (SELECT node FROM up)`;

const SIGNALS_FROM = `
FROM (
  SELECT 0 AS scope, NULL AS path, signal_id, category, reason, certainty, subject_id, subject_name, slot_name,
    pointer, resolved_by
  FROM component_signals WHERE session_id = :session AND component_id = :id
  UNION ALL
  SELECT 1, f.path, f.signal_id, f.category, NULL, NULL, NULL, NULL, NULL, f.pointer, NULL
  FROM file_signals f JOIN json_each(:paths) p ON f.session_id = :session AND f.path = p.value
)
WHERE :category IS NULL OR category = :category`;

export interface SessionReaderRun {
  generatedSince?: string;
  referenceIds?: readonly string[];
  waits?: boolean;
}

export class SessionEvidenceReader {
  private store?: CapturedSourceReader;
  private storeUnavailable?: string;
  private records?: IndexedEvidenceReader;
  private spaceReader?: RemoteReader;
  private readonly models = new Map<string, unknown>();
  private constructor(
    private readonly db: DatabaseSync,
    private readonly dbPath: string,
    readonly sessionId: string,
    private readonly generatedSince: string | null,
    private readonly referenceIds: readonly string[] | undefined,
    private readonly waits: boolean,
  ) {}

  static open(
    dbPath: string,
    sessionId: string,
    { generatedSince, referenceIds, waits = false }: SessionReaderRun = {},
  ): SessionEvidenceReader {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId))
        throw new Error(`Unknown session: ${sessionId}`);
      return new SessionEvidenceReader(db, dbPath, sessionId, generatedSince ?? null, referenceIds, waits);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    try {
      this.records?.close();
      this.store?.close();
    } finally {
      this.db.close();
    }
  }

  private captured(): CapturedSourceReader | undefined {
    if (this.store || this.storeUnavailable !== undefined) return this.store;
    const opened = openCapturedSource(this.db, this.sessionId);
    if (opened.readiness === 'ready') this.store = opened.authority;
    else this.storeUnavailable = opened.reason;
    return this.store;
  }

  private requiredStore(): CapturedSourceReader {
    const store = this.captured();
    if (!store) throw new Error(`Captured source unavailable: ${this.storeUnavailable}`);
    return store;
  }

  evidence(): IndexedEvidenceReader {
    this.records ??= new IndexedEvidenceReader(this.requiredStore().codec.directory);
    return this.records;
  }

  remote(): RemoteReader {
    this.spaceReader ??= new RemoteReader(this.db, this.sessionId, (id) => this.unknownComponent(id));
    return this.spaceReader;
  }

  private unknownComponent(id: string): Error {
    const rows = this.db
      .prepare(
        `SELECT c.component_id AS id, COALESCE(rc.name, r.name) AS name FROM components c
        LEFT JOIN raw_components rc ON rc.session_id = c.session_id AND rc.component_id = c.component_id
        LEFT JOIN remote_components r ON r.session_id = c.session_id AND r.component_id = c.component_id
        WHERE c.session_id = ? AND (c.origin = 'remote' OR rc.component_id IS NOT NULL)`,
      )
      .all(this.sessionId) as Array<{ id: string; name: string | null }>;
    const candidates = rows.map((row) => ({ key: row.id, label: row.name ? `${row.id} (${row.name})` : row.id }));
    return new Error(
      candidates.length
        ? `Unknown component id: ${id}. Closest: ${closest(id, candidates)}`
        : `Unknown component id: ${id}. This session has no components`,
    );
  }

  private assertComponent(id: string): void {
    if (
      !this.db
        .prepare(
          `SELECT 1 FROM components c WHERE c.session_id = ? AND c.component_id = ? AND (c.origin = 'remote'
           OR EXISTS (SELECT 1 FROM raw_components r WHERE r.session_id = c.session_id AND r.component_id = c.component_id))`,
        )
        .get(this.sessionId, id)
    )
      throw this.unknownComponent(id);
  }

  private ownedFiles(id: string): CapturedFileHandle[] {
    const store = this.captured();
    if (!store) return [];
    const files: CapturedFileHandle[] = [];
    for (let offset: number | null = 0; offset !== null; ) {
      const page = store.ownerFiles(id, { roles: OWN_FILE_ROLES, offset, limit: STORE_PAGE });
      files.push(...page.entries.map((entry) => entry.file));
      offset = page.nextOffset;
    }
    return files;
  }

  validate(id: string, draft: string): GenerationDraftCheck {
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA foreign_keys = ON');
      return checkGenerationDraft(db, this.sessionId, id, draft, this.referenceIds);
    } finally {
      db.close();
    }
  }

  component(id: string): unknown {
    const { sessionId } = this;
    const row = this.db
      .prepare(`SELECT ${COMPONENT_COLUMNS} FROM raw_components WHERE session_id = ? AND component_id = ?`)
      .get(sessionId, id);
    const links = componentLinks(this.db, sessionId, id)
      .filter((link) => link.decided_by !== 'generate')
      .map(({ decided_by: _decidedBy, ...link }) => compact({ ...link, slot_name: link.slot_name || null } as Row));
    if (!row) {
      const remote = this.db
        .prepare('SELECT name, description FROM remote_components WHERE session_id = ? AND component_id = ?')
        .get(sessionId, id);
      if (!remote) throw this.unknownComponent(id);
      return { id, origin: 'remote', ...compact(remote), links };
    }
    const { source, ...fields } = row as Row;
    const store = this.captured();
    const definition = store?.ownerFile(id, String(source));
    const allowed = allowedValuesByProp(this.db, sessionId, id);
    const props = (
      this.db
        .prepare(`SELECT ${PROP_COLUMNS} FROM raw_props WHERE session_id = ? AND component_id = ? ORDER BY position`)
        .all(sessionId, id) as PropRow[]
    ).map(
      ({
        source_shape,
        omission_proof_json,
        source_start_line,
        source_end_line,
        source_file_id,
        model,
        default_state,
        default_reason,
        ...prop
      }) => ({
        ...compact(prop),
        ...(source_shape === null ? {} : { sourceShape: JSON.parse(source_shape) as unknown }),
        ...(omission_proof_json === null
          ? {}
          : { omissionProof: readOmissionProof(omission_proof_json)?.kind ?? 'invalid' }),
        ...(definition && source_file_id === definition.fileId && source_start_line !== null
          ? { sourceStartLine: source_start_line, sourceEndLine: source_end_line }
          : {}),
        ...(default_state === null || default_state === 'value'
          ? {}
          : { sourceDefaults: compact({ state: default_state, reason: default_reason }) }),
        ...(model ? { model: true } : {}),
        ...(allowed.has(String(prop.name)) ? { allowedValues: allowed.get(String(prop.name)) } : {}),
      }),
    );
    const slots = (
      this.db
        .prepare(
          'SELECT name, is_default, description FROM raw_slots WHERE session_id = ? AND component_id = ? ORDER BY position',
        )
        .all(sessionId, id) as Row[]
    ).map((slot) => compact(slot));
    return {
      id,
      ...compact(fields),
      definition: definition
        ? fileEntry(definition)
        : { status: store ? 'not-captured' : 'unavailable', ...(store ? {} : { reason: this.storeUnavailable }) },
      props,
      slots,
      links,
    };
  }

  assignment(id: string): { id: string; key: string; file: string; omissions: boolean } {
    const row = this.db
      .prepare(
        `SELECT ${exportKeySql('c')} AS key, c.source AS file,
          EXISTS (SELECT 1 ${OMISSIONS_FROM}) AS omissions
        FROM raw_components c WHERE c.session_id = ? AND c.component_id = ?`,
      )
      .get(this.sessionId, id, this.sessionId, id) as { key: string; file: string; omissions: number } | undefined;
    if (!row) throw this.unknownComponent(id);
    return { id, key: row.key, file: row.file, omissions: row.omissions === 1 };
  }

  derivableModelInputs(id: string): string[] {
    return unnamedModelInputs(this.db, this.sessionId, id).filter((name) => {
      try {
        this.model(id, name);
        return true;
      } catch {
        return false;
      }
    });
  }

  signals(id: string, category: string | undefined, offset: number, limit: number): unknown {
    this.assertComponent(id);
    const parameters = {
      session: this.sessionId,
      id,
      paths: JSON.stringify(this.ownedFiles(id).map((file) => file.canonicalPath)),
      category: category ?? null,
    };
    const total = Number((this.db.prepare(`SELECT count(*) AS n ${SIGNALS_FROM}`).get(parameters) as Row).n);
    const entries = (
      this.db
        .prepare(`SELECT * ${SIGNALS_FROM} ORDER BY scope, path, signal_id LIMIT :limit OFFSET :offset`)
        .all({ ...parameters, limit, offset }) as Row[]
    ).map(({ scope: _scope, pointer, ...signal }) => ({
      ...compact(signal, ['signal_id']),
      pointer: readablePointer(pointer),
    }));
    return {
      ...sqlPage(total, offset, entries),
      ...(this.storeUnavailable !== undefined
        ? { fileSignals: { status: 'unavailable', reason: this.storeUnavailable } }
        : {}),
    };
  }

  tree(id: string, direction: TreeDirection, depth: number | undefined): ComponentTree {
    const rows = this.db.prepare(TREE_SQL).all({
      session: this.sessionId,
      id,
      down: direction === 'up' ? 0 : 1,
      up: direction === 'down' ? 0 : 1,
      since: this.generatedSince,
    }) as Row[];
    const nodeRows = rows.filter((row) => row.direction === 'node');
    if (!nodeRows.find((row) => row.node === id)?.known) throw this.unknownComponent(id);
    const links = (side: 'down' | 'up'): LineageLink[] =>
      rows
        .filter((row) => row.direction === side)
        .map((row) => ({
          parent: String(row.parent_id),
          kind: String(row.kind),
          slot: String(row.slot_name),
          child: String(row.child_id),
        }));
    const walks = (['down', 'up'] as const)
      .filter((side) => direction === 'both' || direction === side)
      .map((side) => [side, walkLineage(id, links(side), side, depth)] as const);
    const within = (node: string) =>
      walks.some(([, walk]) => walk.depths.has(node) && walk.depths.get(node)! <= (depth ?? Infinity));
    const nodes = Object.fromEntries(
      nodeRows
        .filter((row) => within(String(row.node)))
        .sort((a, b) => String(a.node).localeCompare(String(b.node)))
        .map((row) => [
          String(row.node),
          {
            ...(row.name === null ? {} : { name: String(row.name) }),
            openSignals: Number(row.open_signals),
            ...(row.findings === null ? {} : { findings: Number(row.findings) === 1 }),
          },
        ]),
    );
    const truncated = walks.some(([, walk]) => walk.edges.length > TREE_EDGE_CAP);
    return {
      root: id,
      nodes,
      ...Object.fromEntries(walks.map(([side, walk]) => [side, walk.edges.slice(0, TREE_EDGE_CAP)])),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  findings(id: string): unknown {
    const found = componentFindings(this.db, this.sessionId, id, { since: this.generatedSince, waits: this.waits });
    if (found === undefined) {
      this.assertComponent(id);
      return { id, findings: false };
    }
    return found;
  }

  files(id: string, offset: number, limit: number): unknown {
    this.assertComponent(id);
    const page = this.requiredStore().ownerFiles(id, { offset, limit });
    return paged(
      page.total,
      page.nextOffset,
      page.entries.map(({ file, roles }) => ({ ...fileEntry(file), roles })),
    );
  }

  file(path: string, offset: number, limit: number): unknown {
    const store = this.requiredStore();
    const canonical = canonicalSourceFactPath(path);
    const file = store.firstFileByPath(path);
    const owners = store.pathOwners(path, { offset, limit });
    const signals = (
      this.db
        .prepare('SELECT category, pointer FROM file_signals WHERE session_id = ? AND path = ? ORDER BY signal_id')
        .all(this.sessionId, canonical) as Row[]
    ).map(({ pointer, ...signal }) => ({ ...compact(signal, []), pointer: readablePointer(pointer) }));
    if (!file && owners.total === 0 && signals.length === 0) throw this.unknownPath(store, canonical);
    return {
      path: canonical,
      file: file ? fileEntry(file) : null,
      owners: paged(owners.total, owners.nextOffset, owners.entries),
      signals,
    };
  }

  private unknownPath(store: CapturedSourceReader, path: string): Error {
    const paths: Array<{ key: string; label: string }> = [];
    for (let offset: number | null = 0; offset !== null; ) {
      const page = store.pageFiles(offset, STORE_PAGE);
      paths.push(...page.entries.map((file) => ({ key: file.canonicalPath, label: file.canonicalPath })));
      offset = page.nextOffset;
    }
    return new Error(`Unknown file path: ${path}. Closest: ${closest(path, paths)}`);
  }

  private definitionFile(id: string): { store: CapturedSourceReader; file: CapturedFileHandle } {
    this.assertComponent(id);
    const store = this.requiredStore();
    const row = this.db
      .prepare('SELECT source FROM raw_components WHERE session_id = ? AND component_id = ?')
      .get(this.sessionId, id) as { source: string } | undefined;
    const file = row && store.ownerFile(id, row.source);
    if (!file) throw new Error(`No captured definition file for component: ${id}`);
    return { store, file };
  }

  private componentStore(id: string): CapturedSourceReader {
    this.assertComponent(id);
    return this.requiredStore();
  }

  source(id: string, start = 1, end = Number.MAX_SAFE_INTEGER, column = 0): unknown {
    const { store, file } = this.definitionFile(id);
    const lines = store.readLines(file, start, end, SOURCE_PAGE_CODE_UNITS, column);
    const bounds = store.fullFileBounds(file);
    return {
      file: fileEntry(file),
      ...(bounds.full ? { lines: bounds.lines } : {}),
      ranges: lines.ranges,
      nextStart: lines.nextLine,
      ...(lines.nextColumn === null ? {} : { nextColumn: lines.nextColumn }),
    };
  }

  candidates(id: string, name: string): unknown {
    return slimCandidates(readPropCandidates(this.db, this.sessionId, this.componentStore(id), id, name));
  }

  model(id: string, name: string): unknown {
    const key = `${id}\u0000${name}`;
    if (!this.models.has(key))
      this.models.set(key, readPropModel(this.db, this.sessionId, this.componentStore(id), id, name));
    return this.models.get(key);
  }

  componentUsages(
    id: string,
    references: 'renders' | 'all',
    includeStories: boolean,
    offset: number,
    limit: number,
  ): unknown {
    const page = this.componentStore(id).componentUsages(id, offset, limit, {
      ...(references === 'all' ? {} : { kinds: ['jsx', 'call'] }),
      includeStories,
    });
    return paged(
      page.total,
      page.nextOffset,
      page.entries.map(({ evidenceOrdinal, referenceKind, canonicalPath, startLine, endLine, binding }) => ({
        evidenceOrdinal,
        kind: referenceKind,
        path: canonicalPath,
        startLine,
        endLine,
        ...(binding === 'verified' ? {} : { binding }),
      })),
    );
  }

  componentStories(id: string, offset: number, limit: number): unknown {
    return this.componentStore(id).componentStories(id, offset, limit);
  }

  propEvidence(id: string, name: string, offset: number, limit: number): unknown {
    return readStoryPropEvidence(this.componentStore(id), id, name, offset, limit);
  }

  readLocation(ordinal: number): unknown {
    return readEvidenceLocation(this.requiredStore(), ordinal);
  }

  findSymbol(name: string, offset: number, limit: number): unknown {
    const page = this.requiredStore().findSymbol(name, offset, limit);
    return paged(
      page.total,
      page.nextOffset,
      page.entries.map(({ componentId, role, file }) => ({ componentId, role, file: fileEntry(file) })),
    );
  }

  imports(id: string, offset: number, limit: number): unknown {
    const { store, file } = this.definitionFile(id);
    return this.edges(store, store.outgoing(file.fileId, offset, limit), (edge) => edge.targetFileId);
  }

  importers(id: string, offset: number, limit: number): unknown {
    const { store, file } = this.definitionFile(id);
    return this.edges(store, store.importers(file.fileId, offset, limit), (edge) => edge.fromFileId);
  }

  omissions(id: string, offset: number, limit: number): unknown {
    this.assertComponent(id);
    const total = Number((this.db.prepare(`SELECT count(*) AS n ${OMISSIONS_FROM}`).get(this.sessionId, id) as Row).n);
    const rows = this.db
      .prepare(`SELECT name, omission_proof_json ${OMISSIONS_FROM} ORDER BY position LIMIT ? OFFSET ?`)
      .all(this.sessionId, id, limit, offset) as Array<{ name: string; omission_proof_json: string }>;
    const proofs = rows.map((row) => ({ name: row.name, proof: readOmissionProof(row.omission_proof_json) }));
    const fileIds = proofs.flatMap(({ proof }) => proof?.calls.map((call) => call.fileId) ?? []);
    const store = fileIds.length ? this.requiredStore() : undefined;
    const files = store?.filesById(fileIds) ?? new Map<string, CapturedFileHandle>();
    return sqlPage(
      total,
      offset,
      proofs.map(({ name, proof }) =>
        proof
          ? {
              name,
              kind: proof.kind,
              calls: proof.calls.map(({ fileId, start, end }) => {
                const file = files.get(fileId);
                if (!file) return { file: { status: 'not-captured' } };
                return { ...store!.lineRange(file, start, end), file: fileEntry(file) };
              }),
            }
          : { name, status: 'invalid' },
      ),
    );
  }

  private edges<E extends { recordId: string; outcome: string }>(
    store: CapturedSourceReader,
    page: CapturedPage<E>,
    other: (edge: E) => string | null,
  ): unknown {
    const files = store.filesById(page.entries.flatMap((edge) => other(edge) ?? []));
    return paged(
      page.total,
      page.nextOffset,
      page.entries.map((edge) => {
        const target = other(edge);
        const found = target === null ? undefined : files.get(target);
        return { pointer: `@${edge.recordId}`, outcome: edge.outcome, file: found ? fileEntry(found) : null };
      }),
    );
  }
}

export interface ComponentTreeReader {
  readonly sessionId: string;
  tree(componentId: string): ComponentTree;
  close(): void;
}

export function openComponentTreeReader(dbPath: string, sessionId: string): ComponentTreeReader {
  const reader = SessionEvidenceReader.open(dbPath, sessionId);
  return {
    sessionId,
    tree: (componentId) => reader.tree(componentId, 'both', undefined),
    close: () => reader.close(),
  };
}
