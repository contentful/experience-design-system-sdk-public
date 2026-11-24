import { catalogIdentity, SOURCE_CATALOG_FILE } from './validation-receipt.js';
import { currentImportWorkTiming, startImportWorkTiming } from '../../../../../profiling/work-timing.js';
import { profileImportSync } from '../../../../../profiling/import-profile.js';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readSourceInventory } from '../../../../../steps/extraction/source-evidence/discovery-validation.js';
import { readSourceReferences } from '../../../../../steps/extraction/src/component-facts/source-reference-validation.js';
import type { EvidenceValue } from '../../../../../source-evidence/indexed-evidence/types.js';
import type { CapturedFileHandle } from './types.js';
import { ExactSourceCodec, recordId } from './exact-codec.js';
import { StagedTextDigest } from './staged-text.js';
import { SOURCE_UNIT_BYTES } from './types.js';
import { countPreparation, preparationOperation } from '../../../../../profiling/preparation-counters.js';

export const catalogKey = (value: string): string => JSON.stringify(value);
export const catalogString = (value: unknown): string => JSON.parse(String(value)) as string;

function scalar(codec: ExactSourceCodec, root: EvidenceValue, key: string): unknown {
  const value = codec.field(root, key);
  return value === undefined ? undefined : codec.materialize(value);
}
export function requiredField(codec: ExactSourceCodec, root: EvidenceValue, key: string): EvidenceValue {
  const value = codec.field(root, key);
  if (value === undefined) throw new Error(`Missing captured source field: ${key}`);
  return value;
}
function array(codec: ExactSourceCodec, value: EvidenceValue): void {
  if (codec.descriptor(value).kind !== 'array') throw new Error('Expected captured source array');
}

export type CapturedInputInventoryProof =
  | { status: 'ready'; fullFiles: number; fullTextBytes: number; partial: boolean }
  | { status: 'held'; reason: string; fullFiles: number; fullTextBytes: number };

export class SourceCatalog {
  readonly db: DatabaseSync;
  private readonly directory: string;
  private readonly reusable: boolean;
  private readonly expectedIdentity?: string;
  private closed = false;
  private selectedFingerprint?: string;
  private readonly admitRecord?: ReturnType<DatabaseSync['prepare']>;
  private readonly findRecord: ReturnType<DatabaseSync['prepare']>;
  constructor(
    readonly codec: ExactSourceCodec,
    readonly capture: EvidenceValue,
    readonly observations: EvidenceValue,
    root?: EvidenceValue,
    verified?: { directory: string; identity: string },
  ) {
    this.reusable = verified !== undefined;
    this.expectedIdentity = verified?.identity;
    if (verified) {
      this.directory = verified.directory;
      this.assertUnchanged();
      this.db = new DatabaseSync(join(verified.directory, SOURCE_CATALOG_FILE), { readOnly: true });
      try {
        this.db.exec(
          'PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE; CREATE TEMP TABLE selected (file_id TEXT PRIMARY KEY) WITHOUT ROWID; PRAGMA temp.cache_size=-2048;',
        );
        this.findRecord = this.db.prepare('SELECT 1 FROM admitted_records WHERE record_id=?');
        this.assertUnchanged();
        countPreparation('catalogReuses');
      } catch (error) {
        this.db.close();
        throw error;
      }
      return;
    }
    this.directory = mkdtempSync(join(tmpdir(), 'captured-source-catalog-'));
    this.db = new DatabaseSync(join(this.directory, 'catalog.sqlite'));
    try {
      this.db.exec(`PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE;
        CREATE TABLE input_inventory_proof (id INTEGER PRIMARY KEY CHECK(id=1), payload_json TEXT NOT NULL);
        CREATE TABLE input_file_bounds (record_id TEXT PRIMARY KEY, code_units INTEGER NOT NULL, lines INTEGER NOT NULL) WITHOUT ROWID;
        CREATE TABLE input_line_starts (record_id TEXT, start_offset INTEGER, line_number INTEGER NOT NULL,
          PRIMARY KEY(record_id,start_offset)) WITHOUT ROWID;
        CREATE TABLE files (ordinal INTEGER PRIMARY KEY, record_id TEXT, file_id TEXT, canonical_path TEXT,
          display_path TEXT, context_id TEXT, text_hash TEXT, kind TEXT);
        CREATE INDEX paths ON files(canonical_path,ordinal);
        CREATE INDEX ids ON files(file_id,ordinal);
        CREATE TABLE owners (owner TEXT, file_ordinal INTEGER, ref_ordinal INTEGER, role TEXT, name TEXT);
        CREATE INDEX owner_files ON owners(owner,file_ordinal);
        CREATE TABLE owner_refs (owner TEXT, file_ordinal INTEGER, ref_ordinal INTEGER, name TEXT);
        CREATE INDEX owner_membership ON owner_refs(owner,file_ordinal);
        CREATE TABLE edges (ordinal INTEGER PRIMARY KEY, from_id TEXT, target_id TEXT, record_id TEXT);
        CREATE INDEX outgoing ON edges(from_id,ordinal);
        CREATE TABLE contexts (ordinal INTEGER PRIMARY KEY, context_id TEXT, record_id TEXT);
        CREATE TABLE configs (context_id TEXT, file_id TEXT);
        CREATE TABLE reference_paths (path TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TABLE reference_locations (ordinal INTEGER PRIMARY KEY,payload_json TEXT);
        CREATE TABLE admitted_records (record_id TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TABLE selected (file_id TEXT PRIMARY KEY) WITHOUT ROWID;
        BEGIN;`);
      this.admitRecord = this.db.prepare('INSERT OR IGNORE INTO admitted_records VALUES(?)');
      this.findRecord = this.db.prepare('SELECT 1 FROM admitted_records WHERE record_id=?');
      countPreparation('catalogBuilds');
      preparationOperation('catalog-build', () =>
        profileImportSync('source.catalog.build', () => {
          profileImportSync('source.catalog.metadata', () => this.build());
          const proof = profileImportSync('source.catalog.input-inventory-proof', () =>
            this.buildInputInventoryProof(),
          );
          this.db.prepare('INSERT INTO input_inventory_proof VALUES(1,?)').run(JSON.stringify(proof));
          profileImportSync('source.catalog.records', () => {
            if (root) this.admitRecords(root);
            else {
              this.admitRecords(capture);
              this.admitRecords(observations);
            }
          });
          countPreparation('catalogCompletions');
        }),
      );
      this.db.exec('COMMIT');
    } catch (error) {
      this.close();
      throw error;
    }
  }
  private admitRecords(value: EvidenceValue, depth = 0): void {
    countPreparation('catalogRecords');
    if (value === null || typeof value !== 'object') return;
    if (depth > 128) throw new Error('Captured source exceeds supported nesting depth');
    if (this.admitRecord!.run(recordId(value)).changes === 0) return;
    for (const entry of this.codec.entries(value)) this.admitRecords(entry.value, depth + 1);
  }
  assertRecord(value: EvidenceValue): void {
    const work = currentImportWorkTiming();
    work?.count('catalogAdmissionChecks');
    const admitted = work
      ? work.measure('catalogAdmissionMs', () => this.findRecord.get(recordId(value)))
      : this.findRecord.get(recordId(value));
    if (!admitted) throw new Error('Record is outside the completed captured source');
  }
  inputInventoryProof(): CapturedInputInventoryProof {
    const row = this.db.prepare('SELECT payload_json FROM input_inventory_proof WHERE id=1').get();
    if (!row) throw new Error('Captured input inventory proof unavailable');
    return JSON.parse(String(row.payload_json)) as CapturedInputInventoryProof;
  }
  fullFileBounds(recordId: string): { codeUnits: number; lines: number } | undefined {
    const row = this.db.prepare('SELECT code_units,lines FROM input_file_bounds WHERE record_id=?').get(recordId);
    return row ? { codeUnits: Number(row.code_units), lines: Number(row.lines) } : undefined;
  }
  lineAtOffset(recordId: string, offset: number): number | undefined {
    const row = this.db
      .prepare(
        'SELECT line_number FROM input_line_starts WHERE record_id=? AND start_offset<=? ORDER BY start_offset DESC LIMIT 1',
      )
      .get(recordId, offset);
    return row ? Number(row.line_number) : undefined;
  }
  private buildInputInventoryProof(): CapturedInputInventoryProof {
    const timing = startImportWorkTiming('source.catalog.input-inventory-proof-work');
    let status: 'success' | 'error' | 'cancelled' = 'success';
    let fullFiles = 0;
    let fullTextBytes = 0;
    const measure = <T>(metric: 'recordDecodeMs' | 'logicalHashMs', action: () => T): T =>
      timing ? timing.measure(metric, action) : action();
    try {
      const bounds = requiredField(this.codec, this.capture, 'bounds');
      const limits = measure('recordDecodeMs', () =>
        this.codec.materialize(requiredField(this.codec, bounds, 'limits')),
      ) as {
        maxFileBytes: number;
        maxTotalBytes: number;
      };
      if (![limits.maxFileBytes, limits.maxTotalBytes].every((limit) => Number.isSafeInteger(limit) && limit >= 0))
        throw new Error('Invalid captured text bounds');
      const paths = new Set<string>();
      const ids = new Set<string>();
      let identityBytes = 0;
      let partial = false;
      const insertBounds = this.db.prepare('INSERT INTO input_file_bounds VALUES(?,?,?)');
      const insertLine = this.db.prepare('INSERT INTO input_line_starts VALUES(?,?,?)');
      for (const entry of this.codec.entries(requiredField(this.codec, this.capture, 'files'))) {
        timing?.count('recordVisits');
        const file = entry.value;
        const fileId = scalar(this.codec, file, 'fileId') as string;
        const path = scalar(this.codec, file, 'canonicalPath') as string;
        if (!fileId || !path || paths.has(path) || ids.has(fileId))
          throw new Error('Duplicate or missing captured file identity');
        identityBytes += Buffer.byteLength(JSON.stringify([fileId, path]));
        if (identityBytes > SOURCE_UNIT_BYTES)
          throw new Error('Captured file identity inventory exceeds its byte budget');
        paths.add(path);
        ids.add(fileId);
        const captured = requiredField(this.codec, file, 'captured');
        if (scalar(this.codec, captured, 'kind') !== 'full') {
          partial = true;
          continue;
        }
        const text = requiredField(this.codec, captured, 'text');
        const digest = new StagedTextDigest();
        const id = recordId(file);
        let codeUnits = 0;
        let lines = 1;
        insertLine.run(id, 0, lines);
        const update = (chunk: string) => {
          timing?.count('readCalls');
          timing?.count('hashUpdates');
          measure('logicalHashMs', () => digest.update(chunk));
          for (let offset = chunk.indexOf('\n'); offset !== -1; offset = chunk.indexOf('\n', offset + 1))
            insertLine.run(id, codeUnits + offset + 1, ++lines);
          codeUnits += chunk.length;
        };
        if (typeof text === 'string') update(text);
        else for (const chunk of this.codec.entries(text)) update(String(chunk.value));
        const checked = measure('logicalHashMs', () => digest.finish());
        insertBounds.run(id, codeUnits, lines);
        timing?.count('readBytes', checked.utf8Bytes);
        timing?.count('hashedBytes', checked.utf8Bytes);
        fullFiles++;
        fullTextBytes += checked.utf8Bytes;
        if (checked.utf8Bytes > limits.maxFileBytes || fullTextBytes > limits.maxTotalBytes)
          throw new Error('Captured full text exceeds declared bounds');
        if (!scalar(this.codec, file, 'textHash') || checked.textHash !== scalar(this.codec, file, 'textHash'))
          throw new Error('Captured full text hash mismatch');
      }
      return { status: 'ready', fullFiles, fullTextBytes, partial };
    } catch (error) {
      status = error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'error';
      if (status === 'cancelled') throw error;
      return {
        status: 'held',
        reason: error instanceof Error ? error.message : String(error),
        fullFiles,
        fullTextBytes,
      };
    } finally {
      timing?.end(status);
    }
  }
  private build(): void {
    const { codec, capture, observations, db } = this;
    if (scalar(codec, capture, 'schemaVersion') !== 1 || typeof scalar(codec, capture, 'captureId') !== 'string')
      throw new Error('Invalid captured source identity');
    const captureDigest = scalar(codec, capture, 'digest');
    if (captureDigest !== codec.digest(capture, 'digest')) throw new Error('Changed logical source capture');
    const inventory = codec.field(capture, 'inventory');
    if (inventory !== undefined && readSourceInventory(codec.materialize(inventory)).status !== 'available')
      throw new Error('Invalid completed source inventory');
    const files = requiredField(codec, capture, 'files');
    array(codec, files);
    const insertFile = db.prepare('INSERT INTO files VALUES(?,?,?,?,?,?,?,?)');
    const insertOwner = db.prepare('INSERT INTO owners VALUES(?,?,?,?,?)');
    const insertReference = db.prepare('INSERT INTO owner_refs VALUES(?,?,?,?)');
    profileImportSync('source.catalog.files', () => {
      for (const entry of codec.entries(files)) {
        const file = entry.value;
        const captured = requiredField(codec, file, 'captured');
        const kind = scalar(codec, captured, 'kind');
        const fileId = scalar(codec, file, 'fileId');
        const canonicalPath = scalar(codec, file, 'canonicalPath');
        const displayPath = scalar(codec, file, 'displayPath');
        const textHash = scalar(codec, file, 'textHash');
        if (
          typeof fileId !== 'string' ||
          typeof canonicalPath !== 'string' ||
          typeof displayPath !== 'string' ||
          (textHash !== null && (typeof textHash !== 'string' || !/^[a-f0-9]{64}$/.test(textHash))) ||
          !['full', 'excerpts', 'unavailable'].includes(String(kind))
        )
          throw new Error('Invalid captured file metadata');
        if (kind === 'full') {
          const text = requiredField(codec, captured, 'text');
          if (typeof text !== 'string' && codec.descriptor(text).kind !== 'text')
            throw new Error('Invalid captured source text');
        } else if (kind === 'excerpts') array(codec, requiredField(codec, captured, 'ranges'));
        else if (typeof scalar(codec, captured, 'reason') !== 'string')
          throw new Error('Invalid unavailable source reason');
        const ordinal = Number(entry.key);
        insertFile.run(
          ordinal,
          recordId(file),
          catalogKey(fileId),
          catalogKey(canonicalPath),
          catalogKey(displayPath),
          typeof scalar(codec, file, 'compilerContextId') === 'string'
            ? catalogKey(String(scalar(codec, file, 'compilerContextId')))
            : null,
          textHash,
          String(kind),
        );
        const refs = requiredField(codec, file, 'componentRefs');
        array(codec, refs);
        for (const refEntry of codec.entries(refs)) {
          const ref = codec.materialize(refEntry.value) as { componentId: string; name: string; roles: string[] };
          if (
            typeof ref.componentId !== 'string' ||
            typeof ref.name !== 'string' ||
            !Array.isArray(ref.roles) ||
            ref.roles.some((role) => typeof role !== 'string')
          )
            throw new Error('Invalid captured owner reference');
          insertReference.run(catalogKey(ref.componentId), ordinal, Number(refEntry.key), catalogKey(ref.name));
          for (const role of ref.roles)
            insertOwner.run(
              catalogKey(ref.componentId),
              ordinal,
              Number(refEntry.key),
              catalogKey(role),
              catalogKey(ref.name),
            );
        }
      }
    });
    profileImportSync('source.catalog.resolution', () => {
      const resolution = requiredField(codec, capture, 'resolution');
      array(codec, resolution);
      const insertEdge = db.prepare('INSERT INTO edges VALUES(?,?,?,?)');
      for (const entry of codec.entries(resolution)) {
        const from = scalar(codec, entry.value, 'fromFileId');
        const target = scalar(codec, entry.value, 'targetFileId');
        if (typeof from !== 'string' || (target !== undefined && typeof target !== 'string'))
          throw new Error('Invalid captured resolution');
        insertEdge.run(
          Number(entry.key),
          catalogKey(from),
          target === undefined ? null : catalogKey(target),
          recordId(entry.value),
        );
      }
    });
    array(codec, requiredField(codec, capture, 'diagnostics'));
    profileImportSync('source.catalog.compiler-contexts', () => {
      const contexts = codec.field(capture, 'compilerContexts');
      if (contexts !== undefined) {
        array(codec, contexts);
        const insert = db.prepare('INSERT INTO contexts VALUES(?,?,?)');
        const config = db.prepare('INSERT INTO configs VALUES(?,?)');
        for (const entry of codec.entries(contexts)) {
          const contextId = scalar(codec, entry.value, 'contextId');
          if (typeof contextId !== 'string') throw new Error('Invalid captured compiler context');
          insert.run(Number(entry.key), catalogKey(contextId), recordId(entry.value));
          const configs = requiredField(codec, entry.value, 'configFiles');
          array(codec, configs);
          for (const file of codec.entries(configs)) {
            const id = scalar(codec, file.value, 'fileId');
            if (typeof id !== 'string') throw new Error('Invalid captured configuration file');
            config.run(catalogKey(contextId), catalogKey(id));
          }
        }
      }
    });
    profileImportSync('source.catalog.references', () => {
      const references = codec.field(observations, 'referenceIndexes');
      if (references !== undefined) {
        array(codec, references);
        const addPath = db.prepare('INSERT OR IGNORE INTO reference_paths VALUES(?)');
        const addLocation = db.prepare('INSERT INTO reference_locations VALUES(?,?)');
        let ordinal = 0;
        for (const entry of codec.entries(references)) {
          const checked = readSourceReferences(codec.materialize(entry.value));
          if (checked.status !== 'available') throw new Error('Invalid completed source reference index');
          for (const reference of checked.evidence.references) {
            addLocation.run(ordinal++, JSON.stringify(reference.location));
            if (reference.location.canonicalPath) addPath.run(catalogKey(reference.location.canonicalPath));
          }
        }
      }
    });
    const composition = codec.field(observations, 'composition');
    if (composition !== undefined) {
      array(codec, requiredField(codec, composition, 'claims'));
      array(codec, requiredField(codec, composition, 'conflicts'));
    }
    array(codec, requiredField(codec, observations, 'accepted'));
    array(codec, requiredField(codec, observations, 'rejected'));
  }
  file(row: Record<string, unknown>): CapturedFileHandle {
    return {
      ordinal: Number(row.ordinal),
      recordId: String(row.record_id),
      fileId: catalogString(row.file_id),
      canonicalPath: catalogString(row.canonical_path),
      displayPath: catalogString(row.display_path),
      ...(row.context_id !== null ? { compilerContextId: catalogString(row.context_id) } : {}),
      textHash: row.text_hash === null ? null : String(row.text_hash),
      kind: row.kind as CapturedFileHandle['kind'],
    };
  }
  selectOwners(componentIds?: readonly string[]): void {
    const fingerprint = createHash('sha256').update(componentIds === undefined ? 'all' : 'selected');
    for (const id of componentIds ?? []) fingerprint.update(JSON.stringify(id)).update(',');
    const exact = fingerprint.digest('hex');
    if (this.selectedFingerprint === exact) return;
    const { db } = this;
    db.exec('DELETE FROM selected');
    if (!componentIds) db.exec('INSERT OR IGNORE INTO selected SELECT file_id FROM files');
    else {
      const add = db.prepare(`INSERT OR IGNORE INTO selected SELECT f.file_id FROM files f JOIN owner_refs o
        ON o.file_ordinal=f.ordinal WHERE o.owner=?`);
      for (const id of componentIds) add.run(catalogKey(id));
    }
    db.exec(`INSERT OR IGNORE INTO selected SELECT f.file_id FROM files f JOIN reference_paths r
      ON f.canonical_path=r.path`);
    const closure = db.prepare(`INSERT OR IGNORE INTO selected SELECT e.target_id FROM edges e
      JOIN selected s ON s.file_id=e.from_id WHERE e.target_id IS NOT NULL`);
    while (closure.run().changes > 0) {
      /* Complete disk-backed fixed point, including cycles. */
    }
    db.exec(`INSERT OR IGNORE INTO selected SELECT c.file_id FROM configs c JOIN files f
      ON f.context_id=c.context_id JOIN selected s ON s.file_id=f.file_id`);
    this.selectedFingerprint = exact;
  }
  seal(directory: string): string {
    if (this.closed || this.reusable) throw new Error('Source catalog cannot be sealed');
    const destination = join(directory, SOURCE_CATALOG_FILE);
    this.closed = true;
    try {
      this.db.close();
      const path = join(this.directory, 'catalog.sqlite');
      chmodSync(path, 0o400);
      renameSync(path, destination);
      return catalogIdentity(directory);
    } finally {
      rmSync(this.directory, { recursive: true, force: true });
    }
  }
  assertUnchanged(): void {
    if (this.reusable && catalogIdentity(this.directory) !== this.expectedIdentity)
      throw new Error('Changed verified source catalog');
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } finally {
      if (!this.reusable) rmSync(this.directory, { recursive: true, force: true });
    }
  }
}
