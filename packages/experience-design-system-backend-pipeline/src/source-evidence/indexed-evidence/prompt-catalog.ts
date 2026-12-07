import { createHash } from 'node:crypto';
import { chmodSync, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { checkEvidenceTraversal } from './preprocessing.js';
import type { EvidenceCatalogAuthority, EvidenceCatalogPage } from './types.js';

export const PROMPT_CATALOG_FILE = 'prompt-catalog.sqlite';
export const CATALOG_PAGE_BYTES = 64 * 1024;
const CATALOG_ENTRY_BYTES = 16 * 1024;
export const evidencePointer = (...parts: Array<string | number>): string =>
  '/' + parts.map((part) => String(part).replaceAll('~', '~0').replaceAll('/', '~1')).join('/');

function hashFile(path: string, signal?: AbortSignal): EvidenceCatalogAuthority {
  const fd = openSync(path, 'r');
  try {
    const bytes = fstatSync(fd).size;
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(65536);
    let offset = 0;
    while (offset < bytes) {
      signal?.throwIfAborted();
      const loaded = readSync(fd, buffer, 0, Math.min(buffer.length, bytes - offset), offset);
      if (!loaded) throw new Error('Incomplete evidence catalog');
      hash.update(buffer.subarray(0, loaded));
      offset += loaded;
    }
    if (fstatSync(fd).size !== bytes) throw new Error('Changed evidence catalog');
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    closeSync(fd);
  }
}

function identity(value: unknown): string {
  if (value !== null && typeof value === 'object') throw new Error('Unsupported catalog identity');
  return JSON.stringify(value) ?? 'undefined';
}

export class PromptCatalogWriter {
  private readonly path: string;
  private readonly db: DatabaseSync;
  private closed = false;
  private readonly initializeCatalog: StatementSync;
  private readonly insertEntry: StatementSync;
  private readonly incrementTotal: StatementSync;
  private readonly insertPath: StatementSync;
  private readonly insertOwner: StatementSync;
  private readonly insertDefinition: StatementSync;
  private readonly countDefinitions: StatementSync;
  private readonly updateTotal: StatementSync;
  constructor(
    directory: string,
    private readonly signal?: AbortSignal,
  ) {
    this.path = join(directory, PROMPT_CATALOG_FILE);
    closeSync(openSync(this.path, 'wx', 0o600));
    this.db = new DatabaseSync(this.path);
    this.db.exec(`PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE;
      PRAGMA user_version=1;
      CREATE TABLE catalogs (pointer TEXT PRIMARY KEY, total INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE entries (catalog TEXT, ordinal INTEGER, payload TEXT, PRIMARY KEY(catalog,ordinal)) WITHOUT ROWID;
      CREATE TABLE paths (identity TEXT, ordinal INTEGER, PRIMARY KEY(identity,ordinal)) WITHOUT ROWID;
      CREATE TABLE owners (identity TEXT, ordinal INTEGER, PRIMARY KEY(identity,ordinal)) WITHOUT ROWID;
      CREATE TABLE definitions (pointer TEXT PRIMARY KEY, componentId TEXT, source TEXT, sourcePath TEXT) WITHOUT ROWID;
      BEGIN;`);
    this.initializeCatalog = this.db.prepare('INSERT OR IGNORE INTO catalogs VALUES (?,0)');
    this.insertEntry = this.db.prepare('INSERT INTO entries VALUES (?,?,?)');
    this.incrementTotal = this.db.prepare('UPDATE catalogs SET total=total+1 WHERE pointer=?');
    this.insertPath = this.db.prepare('INSERT OR IGNORE INTO paths VALUES (?,?)');
    this.insertOwner = this.db.prepare('INSERT OR IGNORE INTO owners VALUES (?,?)');
    this.insertDefinition = this.db.prepare('INSERT INTO definitions VALUES (?,?,?,?)');
    this.countDefinitions = this.db.prepare(`SELECT COUNT(*) AS total FROM (
      SELECT ordinal FROM owners WHERE identity=? UNION SELECT ordinal FROM paths WHERE identity=?
      UNION SELECT ordinal FROM paths WHERE identity=?)`);
    this.updateTotal = this.db.prepare('UPDATE catalogs SET total=? WHERE pointer=?');
  }
  initialize(pointer: string): void {
    this.initializeCatalog.run(pointer);
  }
  add(catalog: string, ordinal: number, value: Record<string, unknown>): void {
    this.signal?.throwIfAborted();
    checkEvidenceTraversal(value, this.signal, CATALOG_ENTRY_BYTES);
    const payload = JSON.stringify(value);
    if (Buffer.byteLength(payload) > CATALOG_ENTRY_BYTES)
      throw new Error('Evidence catalog metadata exceeds bounded entry size');
    this.initialize(catalog);
    this.insertEntry.run(catalog, ordinal, payload);
    this.incrementTotal.run(catalog);
  }
  file(ordinal: number, file: Record<string, unknown>, sourceKey: string): void {
    this.add('/files', ordinal, {
      fileId: file.fileId,
      path: file.path ?? file.canonicalPath,
      pointer: evidencePointer(sourceKey, 'files', ordinal),
      coverage: file.coverage,
      partial: file.partial,
    });
    for (const path of [file.path, file.canonicalPath]) {
      checkEvidenceTraversal(path, this.signal, CATALOG_ENTRY_BYTES);
      const key = identity(path);
      this.insertPath.run(key, ordinal);
    }
    if (Array.isArray(file.componentRefs))
      for (const ref of file.componentRefs as Array<Record<string, unknown>>) {
        this.signal?.throwIfAborted();
        if (Array.isArray(ref.roles) && ref.roles.includes('definition')) {
          checkEvidenceTraversal(ref.componentId, this.signal, CATALOG_ENTRY_BYTES);
          const key = identity(ref.componentId);
          this.insertOwner.run(key, ordinal);
        }
      }
  }
  component(
    ordinal: number,
    component: Record<string, unknown>,
    candidateFree?: boolean,
    definitionsTotal?: number,
  ): void {
    const componentId = component.component_id ?? component.componentId;
    const definitionsPointer = evidencePointer('components', ordinal, 'definitions');
    this.initialize(definitionsPointer);
    checkEvidenceTraversal([componentId, component.source, component.sourcePath], this.signal, CATALOG_ENTRY_BYTES);
    const identities = [identity(componentId), identity(component.source), identity(component.sourcePath)];
    this.insertDefinition.run(definitionsPointer, ...identities);
    const total = definitionsTotal ?? Number(this.countDefinitions.get(...identities)!.total);
    this.updateTotal.run(total, definitionsPointer);
    this.add('/components', ordinal, {
      name: component.name,
      source: component.source,
      componentId,
      pointer: evidencePointer('components', ordinal),
      inputCount: Array.isArray(component.sourceCandidates) ? component.sourceCandidates.length : undefined,
      propCount: Array.isArray(component.props) ? component.props.length : undefined,
      slotCount: Array.isArray(component.slots) ? component.slots.length : undefined,
      definitions: {
        operation: 'catalog',
        pointer: definitionsPointer,
        total,
        offset: 0,
        nextOffset: total ? 0 : null,
        unread: total,
        complete: !total,
        entries: [],
      },
      definitionStatus: total ? 'indexed' : 'not-captured',
      evidence: candidateFree ? undefined : evidencePointer('componentEvidence', ordinal),
    });
  }
  publish(): EvidenceCatalogAuthority {
    this.db.exec('COMMIT;');
    this.db.close();
    this.closed = true;
    chmodSync(this.path, 0o400);
    return hashFile(this.path, this.signal);
  }
  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}

export function readPromptCatalog(
  directory: string,
  authority: EvidenceCatalogAuthority | undefined,
  pointer: string,
  offset = 0,
  limit = 20,
  signal?: AbortSignal,
  maximumBytes = CATALOG_PAGE_BYTES,
): EvidenceCatalogPage {
  signal?.throwIfAborted();
  if (!authority) throw new Error('Evidence catalog unavailable for legacy artifact');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error('Expected nonnegative offset and positive catalog page size');
  const path = join(directory, PROMPT_CATALOG_FILE);
  const verify = (): void => {
    const current = hashFile(path, signal);
    if (current.bytes !== authority.bytes || current.sha256 !== authority.sha256)
      throw new Error('Changed evidence catalog');
  };
  verify();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE;');
    const catalog = db.prepare('SELECT total FROM catalogs WHERE pointer=?').get(pointer);
    if (!catalog) throw new Error('Unknown evidence catalog pointer');
    const total = Number(catalog.total);
    const entries: EvidenceCatalogPage['entries'] = [];
    let bytes = 1024;
    const definition = db.prepare('SELECT componentId,source,sourcePath FROM definitions WHERE pointer=?').get(pointer);
    const rows = definition
      ? db
          .prepare(
            `SELECT payload FROM entries WHERE catalog='/files' AND ordinal IN (
          SELECT ordinal FROM owners WHERE identity=? UNION SELECT ordinal FROM paths WHERE identity=?
          UNION SELECT ordinal FROM paths WHERE identity=?) ORDER BY ordinal LIMIT ? OFFSET ?`,
          )
          .iterate(definition.componentId, definition.source, definition.sourcePath, Math.min(limit, 100), offset)
      : db
          .prepare('SELECT ordinal,payload FROM entries WHERE catalog=? AND ordinal>=? ORDER BY ordinal LIMIT ?')
          .iterate(pointer, offset, Math.min(limit, 100));
    for (const row of rows) {
      signal?.throwIfAborted();
      const payload = String(row.payload);
      if (bytes + Buffer.byteLength(payload) + 1 > maximumBytes) break;
      if (!definition && Number(row.ordinal) !== offset + entries.length)
        throw new Error('Incomplete evidence catalog page');
      entries.push(JSON.parse(payload) as Record<string, unknown>);
      bytes += Buffer.byteLength(payload) + 1;
    }
    verify();
    const nextOffset = offset + entries.length < total ? offset + entries.length : null;
    return {
      operation: 'catalog',
      pointer,
      total,
      offset,
      nextOffset,
      unread: Math.max(0, total - offset - entries.length),
      complete: offset === 0 && entries.length === total,
      entries,
    };
  } finally {
    db.close();
  }
}
