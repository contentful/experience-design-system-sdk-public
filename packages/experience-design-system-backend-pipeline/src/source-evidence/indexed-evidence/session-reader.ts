import { DatabaseSync } from 'node:sqlite';
import {
  openCapturedSource,
  type CapturedSourceReader,
} from '../../persistence/src/session/repositories/source-evidence-store/reader.js';
import type {
  CapturedFileHandle,
  CapturedPage,
} from '../../persistence/src/session/repositories/source-evidence-store/types.js';
import { canonicalSourceFactPath } from '../../steps/extraction/src/candidates/bind-source-candidates.js';
import { readOmissionProof } from '../../steps/extraction/src/types/omission-proof.js';
import { readEvidenceLocation, readPropCandidates, readPropModel, readStoryPropEvidence } from './captured-reads.js';
import { IndexedEvidenceReader } from './read.js';
import { RemoteReader } from './remote-reader.js';
import { allowedValuesByProp, closest, compact, componentLinks, type Row } from './session-rows.js';
import { walkLineage, type ComponentTree, type LineageLink } from './lineage.js';
import type { TreeDirection } from './types.js';

const TREE_EDGE_CAP = 1000;
const STORE_PAGE = 100;
export const SOURCE_PAGE_CODE_UNITS = 32768;
const OWN_FILE_ROLES = ['definition', 'supplied-source'];
const COMPONENT_COLUMNS = `name, source, framework, status, description, extraction_confidence, needs_review, reject_reason,
  (SELECT b.remote_component_id FROM remote_bindings b
    WHERE b.session_id = raw_components.session_id AND b.component_id = raw_components.component_id) AS remote`;

const readablePointer = (pointer: unknown): unknown =>
  typeof pointer === 'string' && /^[a-f0-9]{64}$/.test(pointer) ? `@${pointer}` : pointer;

const fileEntry = (file: CapturedFileHandle) => ({
  path: file.canonicalPath,
  fileId: file.fileId,
  pointer: `@${file.recordId}`,
  coverage: file.kind,
});

const FINDINGS_SQL = (alias: string) =>
  `(${alias}.status = 'generated' AND ${alias}.cdf_schema IS NULL AND (:since IS NULL OR ${alias}.extracted_at >= :since))`;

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

export class SessionEvidenceReader {
  private store?: CapturedSourceReader;
  private storeUnavailable?: string;
  private records?: IndexedEvidenceReader;
  private spaceReader?: RemoteReader;
  private constructor(
    private readonly db: DatabaseSync,
    readonly sessionId: string,
    private readonly generatedSince: string | null,
  ) {}

  static open(dbPath: string, sessionId: string, generatedSince?: string): SessionEvidenceReader {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId))
        throw new Error(`Unknown session: ${sessionId}`);
      return new SessionEvidenceReader(db, sessionId, generatedSince ?? null);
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

  component(id: string): unknown {
    const { sessionId } = this;
    const row = this.db
      .prepare(`SELECT ${COMPONENT_COLUMNS} FROM raw_components WHERE session_id = ? AND component_id = ?`)
      .get(sessionId, id);
    const links = componentLinks(this.db, sessionId, id).map((link) =>
      compact({ ...link, slot_name: link.slot_name || null } as Row),
    );
    if (!row) {
      const remote = this.db
        .prepare('SELECT name, description FROM remote_components WHERE session_id = ? AND component_id = ?')
        .get(sessionId, id);
      if (!remote) throw this.unknownComponent(id);
      return { id, origin: 'remote', ...compact(remote), links };
    }
    const allowed = allowedValuesByProp(this.db, sessionId, id);
    const props = (
      this.db
        .prepare('SELECT * FROM raw_props WHERE session_id = ? AND component_id = ? ORDER BY position')
        .all(sessionId, id) as Row[]
    ).map((prop) => ({
      ...compact(prop, ['session_id', 'component_id', 'position', 'rationale']),
      ...(allowed.has(String(prop.name)) ? { allowedValues: allowed.get(String(prop.name)) } : {}),
    }));
    const slots = (
      this.db
        .prepare('SELECT * FROM raw_slots WHERE session_id = ? AND component_id = ? ORDER BY position')
        .all(sessionId, id) as Row[]
    ).map((slot) => compact(slot, ['session_id', 'component_id', 'position', 'required']));
    const store = this.captured();
    const definition = store?.ownerFile(id, String(row.source));
    return {
      id,
      origin: 'local',
      ...compact(row),
      definition: definition
        ? fileEntry(definition)
        : { status: store ? 'not-captured' : 'unavailable', ...(store ? {} : { reason: this.storeUnavailable }) },
      props,
      slots,
      links,
    };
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
    ).map(({ scope: _scope, pointer, ...signal }) => ({ ...compact(signal, []), pointer: readablePointer(pointer) }));
    return {
      id,
      total,
      offset,
      nextOffset: offset + entries.length < total ? offset + entries.length : null,
      entries,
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
    const { sessionId } = this;
    const row = this.db
      .prepare(
        `SELECT status, ${FINDINGS_SQL('c')} AS findings, description,
          component_description_rationale AS description_rationale, props_rationale, slots_rationale
        FROM raw_components c WHERE session_id = :session AND component_id = :id`,
      )
      .get({ session: sessionId, id, since: this.generatedSince }) as Row | undefined;
    if (!row) {
      this.assertComponent(id);
      return { id, findings: false };
    }
    if (row.findings !== 1) return { id, status: row.status, findings: false };
    const values = allowedValuesByProp(this.db, sessionId, id);
    const props = (
      this.db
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
      this.db
        .prepare(
          'SELECT name, required, description, rationale FROM raw_slots WHERE session_id = ? AND component_id = ? ORDER BY position',
        )
        .all(sessionId, id) as Row[]
    ).map((slot) => ({ ...compact(slot), required: slot.required === 1 }));
    const links = componentLinks(this.db, sessionId, id)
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

  files(id: string, offset: number, limit: number): unknown {
    this.assertComponent(id);
    const page = this.requiredStore().ownerFiles(id, { offset, limit });
    return {
      id,
      total: page.total,
      offset: page.offset,
      nextOffset: page.nextOffset,
      entries: page.entries.map(({ file, roles }) => ({ ...fileEntry(file), roles })),
    };
  }

  file(path: string, offset: number, limit: number): unknown {
    const store = this.requiredStore();
    const canonical = canonicalSourceFactPath(path);
    const file = store.firstFileByPath(path);
    const owners = store.pathOwners(path, { offset, limit });
    const signals = (
      this.db
        .prepare(
          'SELECT signal_id, category, pointer FROM file_signals WHERE session_id = ? AND path = ? ORDER BY signal_id',
        )
        .all(this.sessionId, canonical) as Row[]
    ).map(({ pointer, ...signal }) => ({ ...compact(signal, []), pointer: readablePointer(pointer) }));
    if (!file && owners.total === 0 && signals.length === 0) throw this.unknownPath(store, canonical);
    return {
      path: canonical,
      file: file ? fileEntry(file) : null,
      owners: { total: owners.total, offset: owners.offset, nextOffset: owners.nextOffset, entries: owners.entries },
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
      id,
      file: fileEntry(file),
      ...(bounds.full ? { lines: bounds.lines } : {}),
      ranges: lines.ranges,
      nextStart: lines.nextLine,
      ...(lines.nextColumn === null ? {} : { nextColumn: lines.nextColumn }),
    };
  }

  candidates(id: string, name: string): unknown {
    return readPropCandidates(this.db, this.sessionId, this.componentStore(id), id, name);
  }

  model(id: string, name: string): unknown {
    return readPropModel(this.db, this.sessionId, this.componentStore(id), id, name);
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
    return {
      id,
      total: page.total,
      offset: page.offset,
      nextOffset: page.nextOffset,
      entries: page.entries.map(
        ({ evidenceOrdinal, referenceKind, canonicalPath, startOffset, endOffset, startLine, endLine, binding }) => ({
          evidenceOrdinal,
          kind: referenceKind,
          path: canonicalPath,
          startOffset,
          endOffset,
          startLine,
          endLine,
          ...(binding === 'verified' ? {} : { binding }),
        }),
      ),
    };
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
    return {
      ...page,
      entries: page.entries.map(({ componentId, role, file }) => ({ componentId, role, file: fileEntry(file) })),
    };
  }

  imports(id: string, offset: number, limit: number): unknown {
    const { store, file } = this.definitionFile(id);
    return this.edges(id, store, file, store.outgoing(file.fileId, offset, limit), (edge) => edge.targetFileId);
  }

  importers(id: string, offset: number, limit: number): unknown {
    const { store, file } = this.definitionFile(id);
    return this.edges(id, store, file, store.importers(file.fileId, offset, limit), (edge) => edge.fromFileId);
  }

  omissions(id: string, offset: number, limit: number): unknown {
    this.assertComponent(id);
    const where = 'FROM raw_props WHERE session_id = ? AND component_id = ? AND omission_proof_json IS NOT NULL';
    const total = Number((this.db.prepare(`SELECT count(*) AS n ${where}`).get(this.sessionId, id) as Row).n);
    const rows = this.db
      .prepare(`SELECT name, omission_proof_json ${where} ORDER BY position LIMIT ? OFFSET ?`)
      .all(this.sessionId, id, limit, offset) as Array<{ name: string; omission_proof_json: string }>;
    const proofs = rows.map((row) => ({ name: row.name, proof: readOmissionProof(row.omission_proof_json) }));
    const fileIds = proofs.flatMap(({ proof }) => proof?.calls.map((call) => call.fileId) ?? []);
    const store = fileIds.length ? this.requiredStore() : undefined;
    const files = store?.filesById(fileIds) ?? new Map<string, CapturedFileHandle>();
    return {
      id,
      total,
      offset,
      nextOffset: offset + rows.length < total ? offset + rows.length : null,
      entries: proofs.map(({ name, proof }) =>
        proof
          ? {
              name,
              kind: proof.kind,
              calls: proof.calls.map(({ fileId, start, end }) => {
                const file = files.get(fileId);
                if (!file) return { start, end, file: { fileId, status: 'not-captured' } };
                return { start, end, ...store!.lineRange(file, start, end), file: fileEntry(file) };
              }),
            }
          : { name, status: 'invalid' },
      ),
    };
  }

  private edges<E extends { recordId: string; outcome: string }>(
    id: string,
    store: CapturedSourceReader,
    file: CapturedFileHandle,
    page: CapturedPage<E>,
    other: (edge: E) => string | null,
  ): unknown {
    const files = store.filesById(page.entries.flatMap((edge) => other(edge) ?? []));
    return {
      id,
      file: fileEntry(file),
      total: page.total,
      offset: page.offset,
      nextOffset: page.nextOffset,
      entries: page.entries.map((edge) => {
        const target = other(edge);
        const found = target === null ? undefined : files.get(target);
        return { pointer: `@${edge.recordId}`, outcome: edge.outcome, file: found ? fileEntry(found) : null };
      }),
    };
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
