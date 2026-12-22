import {
  countImportWork,
  currentImportWorkTiming,
  measureImportWork,
  profileImportWork,
  startImportWorkTiming,
} from '../../../../../profiling/work-timing.js';
import { profileImportSync } from '../../../../../profiling/import-profile.js';
import { createHash } from 'node:crypto';
import { chmodSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readSourceInventory } from '../../../../../steps/extraction/source-evidence/discovery-validation.js';
import { readStoredSourceReferences } from '../../../../../steps/extraction/src/component-facts/source-reference-validation.js';
import { RECORD_INDEX_FILE } from '../../../../../source-evidence/indexed-evidence/record-index.js';
import type { EvidenceValue } from '../../../../../source-evidence/indexed-evidence/types.js';
import type { CapturedFileHandle } from './types.js';
import {
  expandStoredReferenceIndex,
  type StoredSourceReferenceIndex,
} from '../../../../../steps/extraction/src/types/source-references.js';
import type { StoryEvidence } from '../../../../../steps/extraction/src/types/component-facts.js';
import { ExactSourceCodec, recordId } from './exact-codec.js';
import { StagedTextDigest } from './staged-text.js';
import { SOURCE_UNIT_BYTES } from './types.js';
import { countPreparation, preparationOperation } from '../../../../../profiling/preparation-counters.js';

export const SOURCE_LOOKUP_VERSION = 7;
const MIGRATION_LOCK_FILE = '.lookup-migration.sqlite';
export const lookupKey = (value: string): string => JSON.stringify(value);
export const lookupString = (value: unknown): string => JSON.parse(String(value)) as string;

function scalar(codec: ExactSourceCodec, root: EvidenceValue, key: string): unknown {
  const value = codec.field(root, key);
  return value === undefined ? undefined : measureImportWork('materializeMs', () => codec.materialize(value));
}
export function requiredField(codec: ExactSourceCodec, root: EvidenceValue, key: string): EvidenceValue {
  const value = codec.field(root, key);
  if (value === undefined) throw new Error(`Missing captured source field: ${key}`);
  return value;
}
function array(codec: ExactSourceCodec, value: EvidenceValue): void {
  if (codec.descriptor(value).kind !== 'array') throw new Error('Expected captured source array');
}
function storeVersion(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()!.user_version);
}

type StoredStoryEvidence = StoryEvidence & { componentId: string };

export type CapturedInputInventoryProof =
  | { status: 'ready'; fullFiles: number; fullTextBytes: number; partial: boolean }
  | { status: 'held'; reason: string; fullFiles: number; fullTextBytes: number };

export interface CapturedSourceParts {
  codec: ExactSourceCodec;
  root: EvidenceValue;
  capture: EvidenceValue;
  observations: EvidenceValue;
  referenceIndexes?: readonly StoredSourceReferenceIndex[];
  reachability?: { orphans: readonly string[]; references: Map<string, number> };
}

const LOOKUP_TABLES = [
  'input_inventory_proof',
  'input_file_bounds',
  'files',
  'owners',
  'owner_refs',
  'owner_roles',
  'edges',
  'contexts',
  'configs',
  'reference_paths',
  'reference_locations',
  'evidence',
  'unreachable_records',
];

export function writeSourceLookup(db: DatabaseSync, source: CapturedSourceParts): void {
  db.exec(`CREATE TABLE input_inventory_proof (id INTEGER PRIMARY KEY CHECK(id=1), payload_json TEXT NOT NULL);
    CREATE TABLE files (ordinal INTEGER PRIMARY KEY, record_id TEXT, file_id TEXT, canonical_path TEXT,
      display_path TEXT, context_id TEXT, text_hash TEXT, kind TEXT, code_units INTEGER, lines INTEGER);
    CREATE INDEX paths ON files(canonical_path,ordinal);
    CREATE INDEX ids ON files(file_id,ordinal);
    CREATE TABLE owner_refs (file_ordinal INTEGER, ref_ordinal INTEGER, owner TEXT, name TEXT,
      PRIMARY KEY(file_ordinal,ref_ordinal)) WITHOUT ROWID;
    CREATE INDEX owner_membership ON owner_refs(owner,file_ordinal);
    CREATE INDEX symbols ON owner_refs(name);
    CREATE TABLE owner_roles (file_ordinal INTEGER, ref_ordinal INTEGER, role TEXT,
      PRIMARY KEY(file_ordinal,ref_ordinal,role)) WITHOUT ROWID;
    CREATE TABLE edges (ordinal INTEGER PRIMARY KEY, from_id TEXT, target_id TEXT, record_id TEXT, outcome TEXT);
    CREATE INDEX outgoing ON edges(from_id,ordinal);
    CREATE INDEX importers ON edges(target_id,ordinal) WHERE target_id IS NOT NULL;
    CREATE TABLE contexts (ordinal INTEGER PRIMARY KEY, context_id TEXT, record_id TEXT);
    CREATE TABLE configs (context_id TEXT, file_id TEXT);
    CREATE TABLE evidence (ordinal INTEGER PRIMARY KEY, kind TEXT NOT NULL, owner TEXT, file_ref INTEGER,
      location_ref INTEGER, payload_json TEXT);
    CREATE INDEX evidence_owner ON evidence(kind,owner,ordinal);
    CREATE INDEX evidence_file ON evidence(kind,file_ref);
    CREATE TABLE unreachable_records (id TEXT PRIMARY KEY) WITHOUT ROWID;`);
  countPreparation('lookupBuilds');
  preparationOperation('source-lookup-build', () =>
    profileImportSync('source.lookup.build', () => {
      profileImportSync('source.lookup.metadata', () => writeMetadata(db, source));
      const proof = profileImportSync('source.lookup.input-inventory-proof', () =>
        writeInputInventoryProof(db, source),
      );
      db.prepare('INSERT INTO input_inventory_proof VALUES(1,?)').run(JSON.stringify(proof));
      profileImportWork('source.lookup.records', () => {
        const { orphans, references } = source.reachability ?? storedReachability(db, source);
        const insert = db.prepare('INSERT INTO unreachable_records VALUES(?)');
        const release = (id: string, depth: number): void => {
          countImportWork('rowsWritten');
          insert.run(id);
          if (depth >= 128) return;
          for (const entry of source.codec.entries({ ref: id })) {
            if (entry.value === null || typeof entry.value !== 'object') continue;
            const child = recordId(entry.value);
            const current = references.get(child);
            if (current === undefined) continue;
            references.set(child, current - 1);
            if (current === 1) release(child, depth + 1);
          }
        };
        for (const id of orphans) release(id, 0);
      });
      db.exec(`PRAGMA user_version=${SOURCE_LOOKUP_VERSION}`);
      countPreparation('lookupCompletions');
    }),
  );
}

function storedReachability(db: DatabaseSync, { codec, root }: CapturedSourceParts) {
  const references = new Map<string, number>();
  for (const row of db.prepare('SELECT id FROM records').iterate()) {
    const id = String(row.id);
    if (!references.has(id)) references.set(id, 0);
    for (const entry of codec.entries({ ref: id }))
      if (entry.value !== null && typeof entry.value === 'object') {
        const child = recordId(entry.value);
        references.set(child, (references.get(child) ?? 0) + 1);
      }
  }
  const orphans = [...references].flatMap(([id, count]) => (count === 0 && id !== recordId(root) ? [id] : []));
  return { orphans, references };
}

export function withSourceLookupLock<T>(directory: string, action: () => T): T {
  const lock = new DatabaseSync(join(directory, MIGRATION_LOCK_FILE));
  let result: T;
  try {
    lock.exec('PRAGMA busy_timeout=600000; BEGIN EXCLUSIVE');
    result = action();
    lock.exec('COMMIT');
  } finally {
    lock.close();
  }
  rmSync(join(directory, MIGRATION_LOCK_FILE), { force: true });
  return result;
}

export function migrateSourceLookup(directory: string, source: CapturedSourceParts, staleIdentity?: string): void {
  const pending =
    staleIdentity === undefined ? !SourceLookup.current(directory) : source.codec.physicalIdentity() === staleIdentity;
  if (pending) {
    const path = join(directory, RECORD_INDEX_FILE);
    chmodSync(path, 0o600);
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(path);
    } finally {
      chmodSync(path, 0o400);
    }
    try {
      db.exec('PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE; BEGIN IMMEDIATE');
      try {
        countPreparation('lookupMigrations');
        for (const table of LOOKUP_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
        writeSourceLookup(db, source);
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      db.close();
    }
  }
  for (const name of readdirSync(directory))
    if (name.startsWith('.catalog-') || /^validated-catalog-v\d+\.sqlite$/.test(name))
      rmSync(join(directory, name), { recursive: true, force: true });
}

function writeInputInventoryProof(
  db: DatabaseSync,
  { codec, capture }: CapturedSourceParts,
): CapturedInputInventoryProof {
  const timing = startImportWorkTiming('source.lookup.input-inventory-proof-work');
  let status: 'success' | 'error' | 'cancelled' = 'success';
  let fullFiles = 0;
  let fullTextBytes = 0;
  const measure = <T>(metric: 'recordDecodeMs' | 'logicalHashMs', action: () => T): T =>
    timing ? timing.measure(metric, action) : action();
  try {
    const bounds = requiredField(codec, capture, 'bounds');
    const limits = measure('recordDecodeMs', () => codec.materialize(requiredField(codec, bounds, 'limits'))) as {
      maxFileBytes: number;
      maxTotalBytes: number;
    };
    if (![limits.maxFileBytes, limits.maxTotalBytes].every((limit) => Number.isSafeInteger(limit) && limit >= 0))
      throw new Error('Invalid captured text bounds');
    const paths = new Set<string>();
    const ids = new Set<string>();
    let identityBytes = 0;
    let partial = false;
    const insertBounds = db.prepare('UPDATE files SET code_units=?, lines=? WHERE ordinal=?');
    for (const entry of codec.entries(requiredField(codec, capture, 'files'))) {
      timing?.count('recordVisits');
      const file = entry.value;
      const fileId = scalar(codec, file, 'fileId') as string;
      const path = scalar(codec, file, 'canonicalPath') as string;
      if (!fileId || !path || paths.has(path) || ids.has(fileId))
        throw new Error('Duplicate or missing captured file identity');
      identityBytes += Buffer.byteLength(JSON.stringify([fileId, path]));
      if (identityBytes > SOURCE_UNIT_BYTES)
        throw new Error('Captured file identity inventory exceeds its byte budget');
      paths.add(path);
      ids.add(fileId);
      const captured = requiredField(codec, file, 'captured');
      if (scalar(codec, captured, 'kind') !== 'full') {
        partial = true;
        continue;
      }
      const text = requiredField(codec, captured, 'text');
      const digest = new StagedTextDigest();
      let codeUnits = 0;
      let lines = 1;
      const update = (chunk: string) => {
        timing?.count('readCalls');
        timing?.count('hashUpdates');
        measure('logicalHashMs', () => digest.update(chunk));
        for (let offset = chunk.indexOf('\n'); offset !== -1; offset = chunk.indexOf('\n', offset + 1)) lines++;
        codeUnits += chunk.length;
      };
      if (typeof text === 'string') update(text);
      else for (const chunk of codec.entries(text)) update(String(chunk.value));
      const checked = measure('logicalHashMs', () => digest.finish());
      insertBounds.run(codeUnits, lines, Number(entry.key));
      timing?.count('readBytes', checked.utf8Bytes);
      timing?.count('hashedBytes', checked.utf8Bytes);
      fullFiles++;
      fullTextBytes += checked.utf8Bytes;
      if (checked.utf8Bytes > limits.maxFileBytes || fullTextBytes > limits.maxTotalBytes)
        throw new Error('Captured full text exceeds declared bounds');
      if (!scalar(codec, file, 'textHash') || checked.textHash !== scalar(codec, file, 'textHash'))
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

function storedReferenceIndexes(codec: ExactSourceCodec, observations: EvidenceValue): StoredSourceReferenceIndex[] {
  const references = codec.field(observations, 'referenceIndexes');
  if (references === undefined) return [];
  array(codec, references);
  return [...codec.entries(references)].map((entry) => {
    const checked = readStoredSourceReferences(
      expandStoredReferenceIndex(codec.materialize(entry.value) as StoredSourceReferenceIndex),
    );
    if (checked.status !== 'available') throw new Error('Invalid completed source reference index');
    return checked.evidence;
  });
}

function writeMetadata(
  db: DatabaseSync,
  { codec, capture, observations, referenceIndexes }: CapturedSourceParts,
): void {
  if (scalar(codec, capture, 'schemaVersion') !== 1 || typeof scalar(codec, capture, 'captureId') !== 'string')
    throw new Error('Invalid captured source identity');
  const captureDigest = scalar(codec, capture, 'digest');
  if (captureDigest !== codec.digest(capture, 'digest')) throw new Error('Changed logical source capture');
  const inventory = codec.field(capture, 'inventory');
  if (inventory !== undefined && readSourceInventory(codec.materialize(inventory)).status !== 'available')
    throw new Error('Invalid completed source inventory');
  const files = requiredField(codec, capture, 'files');
  array(codec, files);
  const insertFile = db.prepare('INSERT INTO files VALUES(?,?,?,?,?,?,?,?,NULL,NULL)');
  const insertRole = db.prepare('INSERT INTO owner_roles VALUES(?,?,?)');
  const insertReference = db.prepare('INSERT INTO owner_refs VALUES(?,?,?,?)');
  profileImportWork('source.lookup.files', () => {
    for (const entry of codec.entries(files)) {
      countImportWork('recordCount');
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
      countImportWork('rowsWritten');
      measureImportWork('insertMs', () =>
        insertFile.run(
          ordinal,
          recordId(file),
          lookupKey(fileId),
          lookupKey(canonicalPath),
          lookupKey(displayPath),
          typeof scalar(codec, file, 'compilerContextId') === 'string'
            ? lookupKey(String(scalar(codec, file, 'compilerContextId')))
            : null,
          textHash,
          String(kind),
        ),
      );
      const refs = requiredField(codec, file, 'componentRefs');
      array(codec, refs);
      for (const refEntry of codec.entries(refs)) {
        const ref = measureImportWork('materializeMs', () => codec.materialize(refEntry.value)) as {
          componentId: string;
          name: string;
          roles: string[];
        };
        if (
          typeof ref.componentId !== 'string' ||
          typeof ref.name !== 'string' ||
          !Array.isArray(ref.roles) ||
          ref.roles.some((role) => typeof role !== 'string') ||
          new Set(ref.roles).size !== ref.roles.length
        )
          throw new Error('Invalid captured owner reference');
        countImportWork('rowsWritten', 1 + ref.roles.length);
        measureImportWork('insertMs', () => {
          insertReference.run(ordinal, Number(refEntry.key), lookupKey(ref.componentId), lookupKey(ref.name));
          for (const role of ref.roles) insertRole.run(ordinal, Number(refEntry.key), lookupKey(role));
        });
      }
    }
  });
  profileImportSync('source.lookup.resolution', () => {
    const resolution = requiredField(codec, capture, 'resolution');
    array(codec, resolution);
    const insertEdge = db.prepare('INSERT INTO edges VALUES(?,?,?,?,?)');
    for (const entry of codec.entries(resolution)) {
      const from = scalar(codec, entry.value, 'fromFileId');
      const target = scalar(codec, entry.value, 'targetFileId');
      const outcome = scalar(codec, entry.value, 'outcome');
      if (
        typeof from !== 'string' ||
        (target !== undefined && typeof target !== 'string') ||
        typeof outcome !== 'string'
      )
        throw new Error('Invalid captured resolution');
      insertEdge.run(
        Number(entry.key),
        lookupKey(from),
        target === undefined ? null : lookupKey(target),
        recordId(entry.value),
        outcome,
      );
    }
  });
  array(codec, requiredField(codec, capture, 'diagnostics'));
  profileImportSync('source.lookup.compiler-contexts', () => {
    const contexts = codec.field(capture, 'compilerContexts');
    if (contexts !== undefined) {
      array(codec, contexts);
      const insert = db.prepare('INSERT INTO contexts VALUES(?,?,?)');
      const config = db.prepare('INSERT INTO configs VALUES(?,?)');
      for (const entry of codec.entries(contexts)) {
        const contextId = scalar(codec, entry.value, 'contextId');
        if (typeof contextId !== 'string') throw new Error('Invalid captured compiler context');
        insert.run(Number(entry.key), lookupKey(contextId), recordId(entry.value));
        const configs = requiredField(codec, entry.value, 'configFiles');
        array(codec, configs);
        for (const file of codec.entries(configs)) {
          const id = scalar(codec, file.value, 'fileId');
          if (typeof id !== 'string') throw new Error('Invalid captured configuration file');
          config.run(lookupKey(contextId), lookupKey(id));
        }
      }
    }
  });
  const insertEvidence = db.prepare(
    'INSERT INTO evidence VALUES(?,?,?,(SELECT min(ordinal) FROM files WHERE canonical_path=?),NULL,?)',
  );
  let ordinal = 0;
  profileImportWork('source.lookup.references', () => {
    for (const index of referenceIndexes ?? storedReferenceIndexes(codec, observations)) {
      countImportWork('referenceCount', index.references.length);
      for (const reference of index.references)
        insertEvidence.run(
          ordinal++,
          'usage',
          lookupKey(index.componentDeclarationId),
          reference.location.canonicalPath ? lookupKey(reference.location.canonicalPath) : null,
          JSON.stringify(reference.location),
        );
    }
  });
  profileImportWork('source.lookup.evidence', () => {
    const stories = codec.field(observations, 'storyEvidence');
    if (stories === undefined) return;
    array(codec, stories);
    for (const entry of codec.entries(stories)) {
      const evidence = measureImportWork('materializeMs', () => codec.materialize(entry.value)) as StoredStoryEvidence;
      if (typeof evidence.componentId !== 'string' || !Array.isArray(evidence.files))
        throw new Error('Invalid captured story evidence');
      const owner = lookupKey(evidence.componentId);
      const source = (file: number) => ({
        path: evidence.files[file]?.path ?? null,
        title: evidence.files[file]?.title ?? null,
      });
      const path = (file: number) => {
        const value = evidence.files[file]?.path;
        return value ? lookupKey(value) : null;
      };
      for (const { file, ...story } of evidence.stories)
        insertEvidence.run(
          ordinal++,
          'story',
          owner,
          path(file),
          JSON.stringify({ entry: 'story', ...source(file), ...story }),
        );
      for (const { file, ...usage } of evidence.usages)
        insertEvidence.run(
          ordinal++,
          'story',
          owner,
          path(file),
          JSON.stringify({ entry: 'usage', ...source(file), ...usage }),
        );
      countImportWork('rowsWritten', evidence.stories.length + evidence.usages.length);
    }
  });
  const composition = codec.field(observations, 'composition');
  if (composition !== undefined) {
    array(codec, requiredField(codec, composition, 'claims'));
    array(codec, requiredField(codec, composition, 'conflicts'));
  }
  array(codec, requiredField(codec, observations, 'rejected'));
}

export class SourceLookup {
  readonly db: DatabaseSync;
  private selectedFingerprint?: string;
  private readonly findRecord: ReturnType<DatabaseSync['prepare']>;
  constructor(directory: string) {
    this.db = new DatabaseSync(join(directory, RECORD_INDEX_FILE), { readOnly: true });
    try {
      this.db.exec(
        'PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE; CREATE TEMP TABLE selected (file_id TEXT PRIMARY KEY) WITHOUT ROWID; PRAGMA temp.cache_size=-2048;',
      );
      if (storeVersion(this.db) !== SOURCE_LOOKUP_VERSION) throw new Error('Captured source lookup unavailable');
      this.findRecord = this.db.prepare(
        'SELECT 1 FROM records WHERE id=? AND NOT EXISTS(SELECT 1 FROM unreachable_records u WHERE u.id=records.id)',
      );
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  static current(directory: string): boolean {
    const db = new DatabaseSync(join(directory, RECORD_INDEX_FILE), { readOnly: true });
    try {
      return storeVersion(db) === SOURCE_LOOKUP_VERSION;
    } finally {
      db.close();
    }
  }
  assertRecord(value: EvidenceValue): void {
    const work = currentImportWorkTiming();
    work?.count('recordAdmissionChecks');
    const admitted = work
      ? work.measure('recordAdmissionMs', () => this.findRecord.get(recordId(value)))
      : this.findRecord.get(recordId(value));
    if (!admitted) throw new Error('Record is outside the completed captured source');
  }
  inputInventoryProof(): CapturedInputInventoryProof {
    const row = this.db.prepare('SELECT payload_json FROM input_inventory_proof WHERE id=1').get();
    if (!row) throw new Error('Captured input inventory proof unavailable');
    return JSON.parse(String(row.payload_json)) as CapturedInputInventoryProof;
  }
  fullFileBounds(ordinal: number): { codeUnits: number; lines: number } | undefined {
    const row = this.db.prepare('SELECT code_units,lines FROM files WHERE ordinal=?').get(ordinal);
    return row && row.lines !== null ? { codeUnits: Number(row.code_units), lines: Number(row.lines) } : undefined;
  }
  importOutcomes(settled: readonly string[]): Array<{ path: string; outcome: string; pointer: string }> {
    return this.db
      .prepare(
        `SELECT e.outcome,e.record_id,(SELECT f.canonical_path FROM files f WHERE f.file_id=e.from_id
          ORDER BY f.ordinal LIMIT 1) AS path FROM edges e
        WHERE e.outcome NOT IN (SELECT value FROM json_each(?)) ORDER BY e.ordinal`,
      )
      .all(JSON.stringify(settled))
      .map((row) => {
        if (row.path === null) throw new Error('Captured resolution names a file outside the capture');
        return { path: lookupString(row.path), outcome: String(row.outcome), pointer: String(row.record_id) };
      });
  }
  file(row: Record<string, unknown>): CapturedFileHandle {
    return {
      ordinal: Number(row.ordinal),
      recordId: String(row.record_id),
      fileId: lookupString(row.file_id),
      canonicalPath: lookupString(row.canonical_path),
      displayPath: lookupString(row.display_path),
      ...(row.context_id !== null ? { compilerContextId: lookupString(row.context_id) } : {}),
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
      for (const id of componentIds) add.run(lookupKey(id));
    }
    db.exec(`INSERT OR IGNORE INTO selected SELECT f.file_id FROM files f JOIN files r ON f.canonical_path=r.canonical_path
      WHERE r.ordinal IN (SELECT DISTINCT file_ref FROM evidence WHERE kind='usage')`);
    const closure = db.prepare(`INSERT OR IGNORE INTO selected SELECT e.target_id FROM edges e
      JOIN selected s ON s.file_id=e.from_id WHERE e.target_id IS NOT NULL`);
    while (closure.run().changes > 0);
    db.exec(`INSERT OR IGNORE INTO selected SELECT c.file_id FROM configs c JOIN files f
      ON f.context_id=c.context_id JOIN selected s ON s.file_id=f.file_id`);
    this.selectedFingerprint = exact;
  }
  close(): void {
    if (this.db.isOpen) this.db.close();
  }
}
