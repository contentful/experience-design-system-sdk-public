import { writeSourceValidationReceipt, type SourceValidationReceipt } from './validation-receipt.js';
import { profileImportSync } from '../../../../../profiling/import-profile.js';
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  EvidenceRecordIndex,
  RECORD_INDEX_FILE,
} from '../../../../../source-evidence/indexed-evidence/record-index.js';
import { StreamingEvidenceWriter } from '../../../../../source-evidence/indexed-evidence/stream-write.js';
import type { EvidenceValue } from '../../../../../source-evidence/indexed-evidence/types.js';
import { ExactSourceCodec, recordId } from './exact-codec.js';
import { requiredField, writeSourceLookup } from './source-lookup.js';
import {
  capturedStorageDirectory,
  capturedStorePath,
  CapturedSourceReader,
  removeDeletedCapturedStores,
  type SealedCapturedSource,
} from './reader.js';
import type {
  CapturedSourceDescriptor,
  CapturedSourceFinalization,
  CapturedSourceInput,
  CapturedSourceHandle,
  StagedTextHandle,
  StagedTextCoordinates,
  StagedTextLease,
} from './types.js';
import { SOURCE_UNIT_BYTES } from './types.js';
import { initializeCapturedSourceStore } from './schema.js';
import { StagedTextDigest, UnpublishedTextLease } from './staged-text.js';

function assertUnit(value: unknown, budget = { bytes: SOURCE_UNIT_BYTES }, depth = 0): void {
  if (depth > 128) throw new Error('Captured source unit exceeds supported nesting depth');
  budget.bytes -= typeof value === 'string' ? value.length * 6 + 2 : 16;
  if (budget.bytes < 0) throw new Error('Captured source unit requires incremental publication');
  if (Array.isArray(value)) for (const item of value) assertUnit(item, budget, depth + 1);
  else if (value !== null && typeof value === 'object')
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      budget.bytes -= key.length * 6 + 4;
      assertUnit((value as Record<string, unknown>)[key], budget, depth + 1);
    }
  else if (
    value !== undefined &&
    typeof value !== 'string' &&
    typeof value !== 'number' &&
    typeof value !== 'boolean' &&
    value !== null
  )
    throw new Error('Unsupported captured source JSON value');
}
export class CapturedSourceWriter {
  readonly storeId = randomUUID();
  readonly envelopeId: string;
  readonly directory: string;
  private readonly index: EvidenceRecordIndex;
  private readonly records: StreamingEvidenceWriter;
  private readonly spool: DatabaseSync;
  private state: 'writing' | 'sealed' | 'published' | 'aborted' = 'writing';
  private resourcesClosed = false;
  private activeTextLease?: StagedTextLease;
  private sealed?: { descriptor: string; receipt: SourceValidationReceipt };
  private readonly statements: {
    appendOrdinal: ReturnType<DatabaseSync['prepare']>;
    appendEntry: ReturnType<DatabaseSync['prepare']>;
    stageOrdinal: ReturnType<DatabaseSync['prepare']>;
    stageEntry: ReturnType<DatabaseSync['prepare']>;
    stageLookup: ReturnType<DatabaseSync['prepare']>;
    stageScan: ReturnType<DatabaseSync['prepare']>;
    textInsert: ReturnType<DatabaseSync['prepare']>;
    textLookup: ReturnType<DatabaseSync['prepare']>;
  };
  constructor(
    readonly db: DatabaseSync,
    readonly input: CapturedSourceInput,
  ) {
    input.signal?.throwIfAborted();
    const step = db.prepare('SELECT session_id,status,command FROM steps WHERE id=?').get(input.extractionStepId);
    if (!step || step.session_id !== input.sessionId || step.status !== 'pending' || step.command !== 'analyze extract')
      throw new Error('Extraction step is missing, belongs to another session, or is not pending');
    initializeCapturedSourceStore(db);
    removeDeletedCapturedStores(db, input.storageDirectory);
    this.envelopeId = input.envelopeId ?? `source-${randomUUID()}`;
    mkdirSync(capturedStorageDirectory(db, input.storageDirectory), { recursive: true, mode: 0o700 });
    this.directory = capturedStorePath(db, this.storeId, input.storageDirectory);
    mkdirSync(this.directory, { mode: 0o700 });
    let index: EvidenceRecordIndex | undefined,
      records: StreamingEvidenceWriter | undefined,
      spool: DatabaseSync | undefined;
    try {
      index = new EvidenceRecordIndex(this.directory, 'create');
      records = new StreamingEvidenceWriter(this.directory, index, input.signal);
      const path = join(this.directory, '.source-spool.sqlite');
      closeSync(openSync(path, 'wx', 0o600));
      spool = new DatabaseSync(path);
      spool.exec(`PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE;
        CREATE TABLE entries(section TEXT, ordinal INTEGER, key_json TEXT, numeric_key INTEGER, value_json TEXT,
          PRIMARY KEY(section,ordinal)) WITHOUT ROWID;
        CREATE UNIQUE INDEX unique_keys ON entries(section,key_json);
        CREATE TABLE staged_files(key_json TEXT PRIMARY KEY,ordinal INTEGER UNIQUE,payload_json TEXT) WITHOUT ROWID;
        CREATE TABLE staged_texts(text_id TEXT PRIMARY KEY,handle_json TEXT,value_json TEXT) WITHOUT ROWID;
        BEGIN;`);
      this.index = index;
      this.records = records;
      this.spool = spool;
      this.statements = {
        appendOrdinal: spool.prepare('SELECT coalesce(max(ordinal)+1,0) AS n FROM entries WHERE section=?'),
        appendEntry: spool.prepare('INSERT INTO entries VALUES(?,?,?,?,?)'),
        stageOrdinal: spool.prepare('SELECT coalesce(max(ordinal)+1,0) AS n FROM staged_files'),
        stageEntry: spool.prepare(
          'INSERT INTO staged_files VALUES(?,?,?) ON CONFLICT(key_json) DO UPDATE SET payload_json=excluded.payload_json',
        ),
        stageLookup: spool.prepare('SELECT payload_json FROM staged_files WHERE key_json=?'),
        stageScan: spool.prepare('SELECT * FROM staged_files ORDER BY ordinal'),
        textInsert: spool.prepare('INSERT INTO staged_texts VALUES(?,?,?)'),
        textLookup: spool.prepare('SELECT handle_json,value_json FROM staged_texts WHERE text_id=?'),
      };
    } catch (error) {
      spool?.close();
      records?.close();
      index?.close();
      rmSync(this.directory, { recursive: true, force: true });
      throw error;
    }
  }
  private assertWriting(): void {
    this.input.signal?.throwIfAborted();
    if (this.state !== 'writing') throw new Error('Captured source writer is no longer writable');
  }
  stageFile(key: string, metadata: Record<string, unknown>): void {
    this.assertWriting();
    assertUnit(metadata);
    const ordinal = Number(this.statements.stageOrdinal.get()!.n);
    this.statements.stageEntry.run(JSON.stringify(key), ordinal, JSON.stringify(metadata));
  }
  stagedFile(key: string): Record<string, unknown> | undefined {
    this.assertWriting();
    const row = this.statements.stageLookup.get(JSON.stringify(key));
    return row ? (JSON.parse(String(row.payload_json)) as Record<string, unknown>) : undefined;
  }
  *stagedFiles(): Generator<{ key: string; ordinal: number; metadata: Record<string, unknown> }> {
    this.assertWriting();
    for (const row of this.statements.stageScan.iterate()) {
      this.assertWriting();
      yield {
        key: JSON.parse(String(row.key_json)) as string,
        ordinal: Number(row.ordinal),
        metadata: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
      };
    }
  }
  encode(value: unknown): EvidenceValue {
    this.assertWriting();
    assertUnit(value);
    return this.records.encode(value);
  }
  text(chunks: Iterable<string>): EvidenceValue {
    this.assertWriting();
    return this.records.encodeText(chunks);
  }
  stageText(chunks: Iterable<string>, coordinates: StagedTextCoordinates = {}): StagedTextHandle {
    this.assertWriting();
    const startLine = coordinates.startLine ?? 1;
    const codeUnitOffset = coordinates.codeUnitOffset === undefined ? 0 : coordinates.codeUnitOffset;
    if (
      !Number.isSafeInteger(startLine) ||
      startLine < 1 ||
      (codeUnitOffset !== null && (!Number.isSafeInteger(codeUnitOffset) || codeUnitOffset < 0))
    )
      throw new Error('Invalid staged text coordinates');
    const digest = new StagedTextDigest();
    function* measured() {
      for (const chunk of chunks) {
        if (typeof chunk !== 'string' || chunk.length > 65536)
          throw new Error('Invalid staged text input chunk budget');
        digest.update(chunk);
        yield chunk;
      }
    }
    const value = this.records.encodeText(measured());
    this.records.flush();
    const proof = digest.finish();
    if (codeUnitOffset !== null && !Number.isSafeInteger(codeUnitOffset + proof.codeUnits))
      throw new Error('Staged text exceeds supported coordinate count');
    const handle = Object.freeze({ storeId: this.storeId, textId: randomUUID(), ...proof, startLine, codeUnitOffset });
    this.statements.textInsert.run(handle.textId, JSON.stringify(handle), JSON.stringify(value));
    return handle;
  }
  stagedTextValue(handle: StagedTextHandle): EvidenceValue {
    this.assertWriting();
    if (handle.storeId !== this.storeId) throw new Error('Foreign staged text writer');
    const row = this.statements.textLookup.get(handle.textId);
    if (!row || row.handle_json !== JSON.stringify(handle)) throw new Error('Unadmitted staged text descriptor');
    return JSON.parse(String(row.value_json)) as EvidenceValue;
  }
  openStagedText(handle: StagedTextHandle): StagedTextLease {
    const value = this.stagedTextValue(handle);
    if (this.activeTextLease) throw new Error('Staged text lease capacity exceeded');
    const admitted = Object.freeze({ ...handle });
    const lease = new UnpublishedTextLease(
      this.directory,
      this.index,
      admitted,
      value,
      () => this.stagedTextValue(admitted),
      () => {
        if (this.activeTextLease === lease) this.activeTextLease = undefined;
      },
      this.input.signal,
    );
    this.activeTextLease = lease;
    return lease;
  }
  object(entries: Iterable<{ key: string; value: EvidenceValue }>): EvidenceValue {
    this.assertWriting();
    return this.records.encodeEntries('object', entries);
  }
  array(entries: Iterable<EvidenceValue>): EvidenceValue {
    this.assertWriting();
    function* rows() {
      let ordinal = 0;
      for (const value of entries) yield { key: String(ordinal++), value };
    }
    return this.records.encodeEntries('array', rows());
  }
  append(section: string, value: EvidenceValue, key?: string): void {
    this.assertWriting();
    const ordinal = Number(this.statements.appendOrdinal.get(section)!.n);
    const name = key ?? String(ordinal);
    const numeric = /^(0|[1-9]\d*)$/.test(name) && Number(name) < 4294967295 ? Number(name) : null;
    this.statements.appendEntry.run(section, ordinal, JSON.stringify(name), numeric, JSON.stringify(value));
  }
  collection(section: string, kind: 'array' | 'object' = 'array'): EvidenceValue {
    this.assertWriting();
    const order = kind === 'object' ? 'numeric_key IS NULL,numeric_key,ordinal' : 'ordinal';
    const rows = this.spool
      .prepare(`SELECT key_json,value_json FROM entries WHERE section=? ORDER BY ${order}`)
      .iterate(section);
    function* entries() {
      for (const row of rows)
        yield {
          key: JSON.parse(String(row.key_json)) as string,
          value: JSON.parse(String(row.value_json)) as EvidenceValue,
        };
    }
    return this.records.encodeEntries(kind, entries());
  }
  finalize(input: CapturedSourceFinalization): CapturedSourceDescriptor {
    this.assertWriting();
    try {
      const entries: Array<{ key: string; value: EvidenceValue }> = [
        { key: 'schemaVersion', value: 1 },
        { key: 'envelopeId', value: this.envelopeId },
        { key: 'sessionId', value: this.input.sessionId },
        { key: 'extractionStepId', value: this.input.extractionStepId },
        { key: 'revision', value: 'source-evidence-v1' },
        ...(input.candidateDigests !== undefined ? [{ key: 'candidateDigests', value: input.candidateDigests }] : []),
        { key: 'readiness', value: 'ready' },
        { key: 'extractionByteBinding', value: input.extractionByteBinding },
        { key: 'capture', value: input.capture },
        { key: 'observations', value: input.observations },
      ];
      const root = profileImportSync('source.finalize.root', () => this.object(entries));
      const reachability = { orphans: this.records.orphans(recordId(root)), references: this.records.references };
      profileImportSync('source.finalize.seal-index', () => this.index.publish());
      profileImportSync('source.finalize.flush-and-close', () => this.closeResources());
      const codec = new ExactSourceCodec(this.directory, this.input.signal);
      let coverage: CapturedSourceHandle['coverage'];
      try {
        coverage = codec.materialize(
          requiredField(codec, input.capture, 'coverage'),
        ) as CapturedSourceHandle['coverage'];
        const lookup = new DatabaseSync(join(this.directory, RECORD_INDEX_FILE));
        try {
          lookup.exec(
            'PRAGMA cache_size=-2048; PRAGMA cache_spill=OFF; PRAGMA mmap_size=0; PRAGMA temp_store=FILE; BEGIN IMMEDIATE',
          );
          writeSourceLookup(lookup, {
            codec,
            root,
            capture: input.capture,
            observations: input.observations,
            referenceIndexes: input.referenceIndexes,
            reachability,
          });
          lookup.exec('COMMIT');
        } finally {
          lookup.close();
        }
        const candidateDigests = input.candidateDigests;
        if (candidateDigests !== undefined)
          profileImportSync('source.finalize.check-candidate-digests', () => {
            if (codec.descriptor(candidateDigests).kind !== 'object')
              throw new Error('Invalid candidate digest dictionary');
            for (const entry of codec.entries(candidateDigests))
              if (typeof entry.value !== 'string' || !/^[a-f0-9]{64}$/.test(entry.value))
                throw new Error('Invalid owner candidate digest');
          });
      } finally {
        codec.close();
      }
      profileImportSync('source.finalize.write-manifest', () => {
        writeFileSync(
          join(this.directory, 'manifest.json'),
          JSON.stringify({ version: 3, root, recordCount: this.records.recordCount }),
          { mode: 0o400 },
        );
        chmodSync(join(this.directory, 'records.jsonl'), 0o400);
        chmodSync(join(this.directory, RECORD_INDEX_FILE), 0o400);
      });
      this.state = 'sealed';
      const descriptor: CapturedSourceDescriptor = {
        format: 'captured-source-records',
        version: 1,
        handle: {
          storageVersion: 1,
          sessionId: this.input.sessionId,
          storeId: this.storeId,
          rootRecordId: recordId(root),
          envelopeId: this.envelopeId,
          digest: recordId(root),
          extractionStepId: this.input.extractionStepId,
          coverage,
          readiness: 'ready',
        },
      };
      const sealed = new ExactSourceCodec(this.directory, this.input.signal);
      try {
        profileImportSync('source.finalize.validate-manifest', () =>
          sealed.validateManifest(descriptor.handle.rootRecordId),
        );
        this.sealed = {
          descriptor: JSON.stringify(descriptor),
          receipt: { physicalIdentity: sealed.physicalIdentity() },
        };
      } finally {
        sealed.close();
      }
      return descriptor;
    } catch (error) {
      this.abort();
      throw error;
    }
  }
  publish(
    descriptor: CapturedSourceDescriptor,
    complete: (handle: CapturedSourceHandle, source: SealedCapturedSource) => void,
  ): CapturedSourceHandle {
    const sealed = this.sealed;
    if (this.state !== 'sealed' || !sealed || JSON.stringify(descriptor) !== sealed.descriptor)
      throw new Error('Unsealed captured source publication');
    const authority = profileImportSync(
      'extraction.publish.authenticate-source',
      () =>
        new CapturedSourceReader(this.db, descriptor, {
          storageDirectory: this.input.storageDirectory,
          signal: this.input.signal,
          verified: sealed.receipt,
        }),
    );
    try {
      this.db.exec('BEGIN');
    } catch (error) {
      authority.close();
      throw error;
    }
    try {
      const step = this.db
        .prepare('SELECT session_id,status,command FROM steps WHERE id=?')
        .get(this.input.extractionStepId);
      if (
        !step ||
        step.session_id !== this.input.sessionId ||
        step.status !== 'pending' ||
        step.command !== 'analyze extract'
      )
        throw new Error('Extraction step changed before source publication');
      profileImportSync('extraction.publish.envelope-writes', () => {
        writeSourceValidationReceipt(this.db, descriptor, sealed.receipt);
        this.db
          .prepare(
            `INSERT INTO session_source_envelopes(envelope_id,session_id,step_id,digest,payload_json,created_at)
        VALUES(?,?,?,?,?,?)`,
          )
          .run(
            descriptor.handle.envelopeId,
            this.input.sessionId,
            this.input.extractionStepId,
            descriptor.handle.digest,
            JSON.stringify(descriptor),
            new Date().toISOString(),
          );
        this.db
          .prepare('INSERT INTO session_captured_source_roots(envelope_id,descriptor_json) VALUES(?,?)')
          .run(descriptor.handle.envelopeId, JSON.stringify(descriptor));
      });
      profileImportSync('extraction.publish.completion-writes', () =>
        complete(descriptor.handle, { codec: authority.codec, observations: authority.observations }),
      );
      const row = this.db
        .prepare(
          `SELECT status,CASE WHEN length(CAST(outputs AS BLOB))<=65536 THEN outputs END AS outputs
        FROM steps WHERE id=?`,
        )
        .get(this.input.extractionStepId)!;
      if (row.outputs === null) throw new Error('Source completion requires compact step metadata');
      const outputs = JSON.parse(String(row.outputs)) as Record<string, string>;
      if (
        row.status !== 'complete' ||
        outputs.sourceEnvelopeId !== descriptor.handle.envelopeId ||
        outputs.sourceEnvelopeDigest !== descriptor.handle.digest ||
        outputs.sourceExtractionStepId !== String(this.input.extractionStepId)
      )
        throw new Error('Source publication requires complete exact extraction outputs');
      authority.assertCurrent();
      profileImportSync('extraction.publish.commit', () => this.db.exec('COMMIT'));
      this.state = 'published';
      return descriptor.handle;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      authority.close();
    }
  }
  private closeResources(): void {
    if (this.resourcesClosed) return;
    this.resourcesClosed = true;
    this.activeTextLease?.close();
    try {
      this.records.close();
    } finally {
      try {
        this.index.close();
      } finally {
        this.spool.close();
        rmSync(join(this.directory, '.source-spool.sqlite'), { force: true });
        rmSync(join(this.directory, '.source-spool.sqlite-journal'), { force: true });
      }
    }
  }
  abort(): void {
    if (this.state === 'aborted') return;
    if (this.state === 'published') throw new Error('Published source artifacts cannot be aborted');
    this.state = 'aborted';
    try {
      this.closeResources();
    } finally {
      rmSync(this.directory, { recursive: true, force: true });
    }
  }
}
export function beginCapturedSource(db: DatabaseSync, input: CapturedSourceInput): CapturedSourceWriter {
  return new CapturedSourceWriter(db, input);
}
export function appendCapturedFile(writer: CapturedSourceWriter, file: EvidenceValue): void {
  writer.append('files', file);
}
export function appendObservation(writer: CapturedSourceWriter, section: string, record: EvidenceValue): void {
  writer.append(`observations:${section}`, record);
}
export function appendCandidateDigest(writer: CapturedSourceWriter, componentId: string, digest: string): void {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid owner candidate digest');
  writer.append('candidateDigests', digest, componentId);
}
export function finalizeCapturedSource(
  writer: CapturedSourceWriter,
  input: CapturedSourceFinalization,
): CapturedSourceDescriptor {
  return writer.finalize(input);
}
export function abortCapturedSource(writer: CapturedSourceWriter): void {
  writer.abort();
}
