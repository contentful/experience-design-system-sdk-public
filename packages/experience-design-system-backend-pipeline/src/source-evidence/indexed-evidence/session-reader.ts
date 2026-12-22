import { DatabaseSync } from 'node:sqlite';
import {
  openCapturedSource,
  type CapturedSourceReader,
} from '../../persistence/src/session/repositories/source-evidence-store/reader.js';
import type { CapturedFileHandle } from '../../persistence/src/session/repositories/source-evidence-store/types.js';
import { canonicalSourceFactPath } from '../../steps/extraction/src/candidates/bind-source-candidates.js';
import { countCharacterEdits } from '../../steps/generation/src/helpers/existing-entities/count-character-edits.js';
import { IndexedEvidenceReader } from './read.js';
import type { TreeDirection } from './types.js';

type Row = Record<string, unknown>;

const TREE_EDGE_CAP = 1000;
const STORE_PAGE = 100;
const SUGGESTIONS = 5;

const camel = (key: string): string => key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

function compact(row: Row, omit: readonly string[] = ['session_id', 'component_id', 'position']): Row {
  const result: Row = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || omit.includes(key)) continue;
    if (key.endsWith('_json') && typeof value === 'string') result[camel(key.slice(0, -5))] = JSON.parse(value);
    else result[camel(key)] = value;
  }
  return result;
}

function closest(target: string, candidates: ReadonlyArray<{ key: string; label: string }>): string {
  return candidates
    .map((candidate) => ({ ...candidate, edits: countCharacterEdits(target, candidate.key) }))
    .sort((a, b) => a.edits - b.edits || a.key.localeCompare(b.key))
    .slice(0, SUGGESTIONS)
    .map((candidate) => candidate.label)
    .join(', ');
}

const fileEntry = (file: CapturedFileHandle) => ({
  path: file.canonicalPath,
  fileId: file.fileId,
  pointer: `@${file.recordId}`,
  coverage: file.kind,
});

const TREE_SQL = `
WITH RECURSIVE
down(depth, parent_id, kind, slot_name, child_id, path, cycle) AS (
  SELECT 1, parent_id, kind, slot_name, child_id, :sep || parent_id || :sep, child_id = parent_id
  FROM component_links WHERE session_id = :session AND parent_id = :id AND :down
  UNION ALL
  SELECT d.depth + 1, l.parent_id, l.kind, l.slot_name, l.child_id, d.path || d.child_id || :sep,
    instr(d.path || d.child_id || :sep, :sep || l.child_id || :sep) > 0
  FROM down d JOIN component_links l ON l.session_id = :session AND l.parent_id = d.child_id
  WHERE NOT d.cycle AND d.depth < :depth
  LIMIT :cap
),
up(depth, parent_id, kind, slot_name, child_id, path, cycle) AS (
  SELECT 1, parent_id, kind, slot_name, child_id, :sep || child_id || :sep, child_id = parent_id
  FROM component_links WHERE session_id = :session AND child_id = :id AND :up
  UNION ALL
  SELECT u.depth + 1, l.parent_id, l.kind, l.slot_name, l.child_id, u.path || u.parent_id || :sep,
    instr(u.path || u.parent_id || :sep, :sep || l.parent_id || :sep) > 0
  FROM up u JOIN component_links l ON l.session_id = :session AND l.child_id = u.parent_id
  WHERE NOT u.cycle AND u.depth < :depth
  LIMIT :cap
),
edges(direction, depth, parent_id, kind, slot_name, child_id, cycle, node) AS (
  SELECT 'root', 0, NULL, NULL, NULL, NULL, 0, :id
  UNION ALL SELECT 'down', depth, parent_id, kind, slot_name, child_id, cycle, child_id FROM down
  UNION ALL SELECT 'up', depth, parent_id, kind, slot_name, child_id, cycle, parent_id FROM up
)
SELECT e.direction, e.depth, e.parent_id, e.kind, e.slot_name, e.child_id, e.cycle, e.node,
  c.component_id IS NOT NULL AS known, COALESCE(rc.name, r.name) AS name,
  (SELECT count(*) FROM component_signals s
    WHERE s.session_id = :session AND s.component_id = e.node AND s.resolved_by IS NULL) AS open_signals
FROM edges e
LEFT JOIN components c ON c.session_id = :session AND c.component_id = e.node
LEFT JOIN raw_components rc ON rc.session_id = :session AND rc.component_id = e.node
LEFT JOIN remote_components r ON r.session_id = :session AND r.component_id = e.node
ORDER BY e.direction, e.depth, e.parent_id, e.kind, e.slot_name, e.child_id`;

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
  private constructor(
    private readonly db: DatabaseSync,
    readonly sessionId: string,
  ) {}

  static open(dbPath: string, sessionId: string): SessionEvidenceReader {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId))
        throw new Error(`Unknown session: ${sessionId}`);
      return new SessionEvidenceReader(db, sessionId);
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

  private unknownComponent(id: string): Error {
    const rows = this.db
      .prepare(
        `SELECT c.component_id AS id, COALESCE(rc.name, r.name) AS name FROM components c
        LEFT JOIN raw_components rc ON rc.session_id = c.session_id AND rc.component_id = c.component_id
        LEFT JOIN remote_components r ON r.session_id = c.session_id AND r.component_id = c.component_id
        WHERE c.session_id = ?`,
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
    if (!this.db.prepare('SELECT 1 FROM components WHERE session_id = ? AND component_id = ?').get(this.sessionId, id))
      throw this.unknownComponent(id);
  }

  private ownedFiles(id: string): CapturedFileHandle[] {
    const store = this.captured();
    if (!store) return [];
    const files: CapturedFileHandle[] = [];
    for (let offset: number | null = 0; offset !== null; ) {
      const page = store.ownerFiles(id, { offset, limit: STORE_PAGE });
      files.push(...page.entries.map((entry) => entry.file));
      offset = page.nextOffset;
    }
    return files;
  }

  component(id: string): unknown {
    const { sessionId } = this;
    const row = this.db
      .prepare('SELECT * FROM raw_components WHERE session_id = ? AND component_id = ?')
      .get(sessionId, id);
    const links = (
      this.db
        .prepare(
          `SELECT l.kind, l.slot_name, l.child_id, l.decided_by, COALESCE(c.name, r.name) AS child_name
          FROM component_links l
          LEFT JOIN raw_components c ON c.session_id = l.session_id AND c.component_id = l.child_id
          LEFT JOIN remote_components r ON r.session_id = l.session_id AND r.component_id = l.child_id
          WHERE l.session_id = ? AND l.parent_id = ? ORDER BY l.kind, l.slot_name, l.child_id`,
        )
        .all(sessionId, id) as Row[]
    ).map((link) => compact({ ...link, slot_name: link.slot_name || null }));
    if (!row) {
      const remote = this.db
        .prepare('SELECT name, description FROM remote_components WHERE session_id = ? AND component_id = ?')
        .get(sessionId, id);
      if (!remote) throw this.unknownComponent(id);
      return { id, origin: 'remote', ...compact(remote), links };
    }
    const allowed = new Map<string, unknown[]>();
    for (const value of this.db
      .prepare(
        'SELECT prop_name, value FROM raw_prop_allowed_values WHERE session_id = ? AND component_id = ? ORDER BY prop_name, position',
      )
      .all(sessionId, id) as Array<{ prop_name: string; value: string }>)
      allowed.set(value.prop_name, [...(allowed.get(value.prop_name) ?? []), value.value]);
    const props = (
      this.db
        .prepare('SELECT * FROM raw_props WHERE session_id = ? AND component_id = ? ORDER BY position')
        .all(sessionId, id) as Row[]
    ).map((prop) => ({
      ...compact(prop),
      ...(allowed.has(String(prop.name)) ? { allowedValues: allowed.get(String(prop.name)) } : {}),
    }));
    const slots = (
      this.db
        .prepare('SELECT * FROM raw_slots WHERE session_id = ? AND component_id = ? ORDER BY position')
        .all(sessionId, id) as Row[]
    ).map((slot) => compact(slot));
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
    ).map(({ scope: _scope, pointer, ...signal }) => ({ ...compact(signal, []), pointer }));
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

  tree(id: string, direction: TreeDirection, depth: number | undefined): unknown {
    const rows = this.db.prepare(TREE_SQL).all({
      session: this.sessionId,
      id,
      sep: '\u001f',
      down: direction === 'up' ? 0 : 1,
      up: direction === 'down' ? 0 : 1,
      depth: depth ?? Number.MAX_SAFE_INTEGER,
      cap: TREE_EDGE_CAP,
    }) as Row[];
    if (!rows[0]!.known) throw this.unknownComponent(id);
    const nodes: Record<string, unknown> = {};
    const edges = { down: new Map<string, Row>(), up: new Map<string, Row>() };
    const paths = { down: 0, up: 0 };
    for (const row of rows) {
      nodes[String(row.node)] ??= {
        ...(row.name === null ? {} : { name: row.name }),
        openSignals: row.open_signals,
      };
      if (row.direction === 'root') continue;
      const direction = row.direction as 'down' | 'up';
      paths[direction]++;
      const key = JSON.stringify([row.parent_id, row.kind, row.slot_name, row.child_id]);
      const seen = edges[direction].get(key);
      if (seen) {
        if (row.cycle) seen.cycle = true;
        continue;
      }
      edges[direction].set(key, {
        depth: row.depth,
        parent: row.parent_id,
        kind: row.kind,
        ...(row.slot_name ? { slot: row.slot_name } : {}),
        child: row.child_id,
        ...(row.cycle ? { cycle: true } : {}),
      });
    }
    return {
      root: id,
      nodes,
      ...(direction === 'up' ? {} : { down: [...edges.down.values()] }),
      ...(direction === 'down' ? {} : { up: [...edges.up.values()] }),
      ...(paths.down >= TREE_EDGE_CAP || paths.up >= TREE_EDGE_CAP ? { truncated: true } : {}),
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
    ).map(({ pointer, ...signal }) => ({ ...compact(signal, []), pointer }));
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
}
