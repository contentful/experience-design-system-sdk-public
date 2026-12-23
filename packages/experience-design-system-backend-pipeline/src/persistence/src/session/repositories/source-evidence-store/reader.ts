import { observeGenerationMemoryBound } from '../../../../../memory/generation-memory-mode.js';
import {
  readSourceValidationReceipt,
  writeSourceValidationReceipt,
  type SourceValidationReceipt,
} from './validation-receipt.js';
import { BoundedResidentCache } from '../../../../../memory/bounded-resident-cache.js';
import type { DatabaseSync } from 'node:sqlite';
import { rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { SourceEvidenceHandle } from '../db.js';
import type { EvidenceValue } from '../../../../../source-evidence/indexed-evidence/types.js';
import type { SourceFactLocation } from '../../../../../steps/extraction/src/candidates/types.js';
import type { SourceCompilerReference } from '../../../../../steps/extraction/src/types/source-references.js';
import { canonicalSourceFactPath } from '../../../../../steps/extraction/src/candidates/bind-source-candidates.js';
import { ExactSourceCodec, recordId } from './exact-codec.js';
import {
  requiredField,
  migrateSourceLookup,
  SourceLookup,
  withSourceLookupLock,
  type CapturedSourceParts,
  lookupKey,
  lookupString,
  type CapturedInputInventoryProof,
} from './source-lookup.js';
import type { CapturedFileHandle, CapturedPage, CapturedSourceDescriptor, CapturedSourceHandle } from './types.js';
import { CAPTURED_SOURCE_REVISION, SOURCE_PAGE_BYTES } from './types.js';
import { countPreparation, preparationOperation } from '../../../../../profiling/preparation-counters.js';

export function capturedStorageDirectory(db: DatabaseSync, configured?: string): string {
  if (configured) return resolve(configured);
  const row = db
    .prepare('PRAGMA database_list')
    .all()
    .find((entry) => entry.name === 'main');
  if (!row || typeof row.file !== 'string' || !row.file) throw new Error('Explicit source storage directory required');
  return join(dirname(row.file), 'captured-source-records');
}
export function capturedStorePath(db: DatabaseSync, storeId: string, configured?: string): string {
  if (!/^[a-f0-9-]{36}$/.test(storeId)) throw new Error('Invalid captured source store identity');
  return join(capturedStorageDirectory(db, configured), storeId);
}
export function removeDeletedCapturedStores(db: DatabaseSync, configured?: string): void {
  const rows = db.prepare('SELECT store_id FROM session_captured_source_garbage').all() as Array<{ store_id: string }>;
  const forget = db.prepare('DELETE FROM session_captured_source_garbage WHERE store_id = ?');
  for (const { store_id: storeId } of rows) {
    try {
      if (/^[a-f0-9-]{36}$/.test(storeId))
        rmSync(capturedStorePath(db, storeId, configured), { recursive: true, force: true });
    } catch {
      continue;
    }
    forget.run(storeId);
  }
}
function limits(offset: number, limit: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Invalid captured source page bounds');
}
export type CapturedSourceTextPage = CapturedPage<{
  rangeOrdinal: number;
  startLine: number;
  endLine: number;
  codeUnitOffset: number | null;
  text: string;
}>;

export interface CapturedLinePage {
  ranges: Array<{ startLine: number; endLine: number; text: string }>;
  nextLine: number | null;
  nextColumn: number | null;
}

export class CapturedSourceReader {
  readonly handle: Readonly<CapturedSourceHandle>;
  readonly codec: ExactSourceCodec;
  readonly capture: EvidenceValue;
  readonly observations: EvidenceValue;
  private readonly lookup: SourceLookup;
  private readonly physicalProof: string;
  private closed = false;
  private readonly lookupStatements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  private sourceCheckStatement?: ReturnType<DatabaseSync['prepare']>;
  private snapshotDepth = 0;
  private readonly signal?: AbortSignal;
  private readonly lineStarts = new BoundedResidentCache<number[]>({
    maxBytes: 4 * 1024 * 1024,
    maxEntries: 256,
    idleMs: 60000,
  });
  private readonly locationBindings = new BoundedResidentCache<Pick<SourceFactLocation, 'fileId' | 'binding'>>({
    maxBytes: 512 * 1024,
    maxEntries: 4096,
    idleMs: 60000,
  });
  constructor(
    private readonly db: DatabaseSync,
    descriptor: CapturedSourceDescriptor,
    options: {
      storageDirectory?: string;
      signal?: AbortSignal;
      persistValidation?: boolean;
      verified?: SourceValidationReceipt;
    } = {},
  ) {
    this.signal = options.signal;
    this.handle = Object.freeze({ ...descriptor.handle });
    this.codec = new ExactSourceCodec(
      capturedStorePath(db, this.handle.storeId, options.storageDirectory),
      options.signal,
    );
    try {
      const physicalProof = this.codec.physicalIdentity();
      const saved = options.verified ?? readSourceValidationReceipt(db, descriptor);
      const stale = saved !== undefined && saved.physicalIdentity !== physicalProof;
      if (stale && options.verified) throw new Error('Changed captured source physical identity');
      const directory = capturedStorePath(db, this.handle.storeId, options.storageDirectory);
      const legacy = !SourceLookup.current(directory);
      if (legacy && options.verified) throw new Error('Captured source lookup unavailable');
      const receipt = stale || legacy ? undefined : saved;
      const root = { ref: this.handle.rootRecordId };
      const parts =
        legacy || stale
          ? withSourceLookupLock(directory, () => {
              const verified = this.verifyEnvelope(root);
              migrateSourceLookup(directory, verified, stale ? physicalProof : undefined);
              return verified;
            })
          : this.verifyEnvelope(root);
      this.capture = parts.capture;
      this.observations = parts.observations;
      this.physicalProof = this.codec.physicalIdentity();
      if (!legacy && !stale && this.physicalProof !== physicalProof)
        throw new Error('Changed captured source physical identity');
      this.lookup = new SourceLookup(directory);
      try {
        if (!receipt && (stale || legacy || options.persistValidation))
          try {
            writeSourceValidationReceipt(db, descriptor, { physicalIdentity: this.physicalProof }, stale || legacy);
          } catch (error) {
            if (!(stale || legacy) || (error as { errcode?: number }).errcode !== 8) throw error;
          }
        if (this.codec.physicalIdentity() !== this.physicalProof)
          throw new Error('Changed captured source physical identity');
      } catch (error) {
        this.lookup.close();
        throw error;
      }
      if (receipt) countPreparation('verificationReuses');
    } catch (error) {
      this.codec.close();
      throw error;
    }
  }
  private verifyEnvelope(root: EvidenceValue): CapturedSourceParts {
    this.codec.validateManifest(this.handle.rootRecordId);
    for (const [key, expected] of Object.entries({
      schemaVersion: 1,
      envelopeId: this.handle.envelopeId,
      sessionId: this.handle.sessionId,
      extractionStepId: this.handle.extractionStepId,
      revision: CAPTURED_SOURCE_REVISION,
      readiness: 'ready',
    })) {
      const value = requiredField(this.codec, root, key);
      if (this.codec.materialize(value) !== expected) throw new Error('Invalid logical source envelope identity');
    }
    const capture = requiredField(this.codec, root, 'capture');
    const observations = requiredField(this.codec, root, 'observations');
    const coverage = this.codec.materialize(requiredField(this.codec, capture, 'coverage'));
    if (
      coverage !== this.handle.coverage ||
      !['partial', 'unavailable', 'complete-within-declared-bound'].includes(String(coverage))
    )
      throw new Error('Invalid source coverage');
    return { codec: this.codec, root, capture, observations };
  }
  assertCurrent(): void {
    countPreparation('authorityChecks');
    if (this.closed) throw new Error('Captured source reader is closed');
    this.signal?.throwIfAborted();
    if (this.snapshotDepth > 0) return;
    countPreparation('sourceBoundaryChecks');
    const statement = (this.sourceCheckStatement ??= this.db.prepare(
      `SELECT e.digest,r.descriptor_json,r.current,s.status,s.command,s.session_id
      FROM session_source_envelopes e JOIN session_captured_source_roots r ON r.envelope_id=e.envelope_id
      JOIN steps s ON s.id=e.step_id WHERE e.envelope_id=? AND e.session_id=? AND e.step_id=?`,
    ));
    const row = statement.get(this.handle.envelopeId, this.handle.sessionId, this.handle.extractionStepId);
    if (
      !row ||
      row.digest !== this.handle.digest ||
      row.current !== 1 ||
      row.status !== 'complete' ||
      row.command !== 'analyze extract' ||
      row.session_id !== this.handle.sessionId
    )
      throw new Error('Stale captured source authority');
    const descriptor = JSON.parse(String(row.descriptor_json)) as CapturedSourceDescriptor;
    if (JSON.stringify(descriptor.handle) !== JSON.stringify(this.handle))
      throw new Error('Stale captured source authority');
    if (this.codec.physicalIdentity() !== this.physicalProof)
      throw new Error('Changed captured source physical identity');
  }
  withStableSnapshot<T>(read: () => T): T {
    this.assertCurrent();
    this.snapshotDepth++;
    let complete = false;
    try {
      const result = this.codec.withStableCache(read);
      complete = true;
      return result;
    } finally {
      this.snapshotDepth--;
      if (complete) this.assertCurrent();
    }
  }
  private currentResult<T>(value: T): T {
    this.assertCurrent();
    return value;
  }
  private lookupStatement(sql: string): ReturnType<DatabaseSync['prepare']> {
    const existing = this.lookupStatements.get(sql);
    if (existing) return existing;
    if (this.lookupStatements.size >= 24) throw new Error('Captured source statement capability exceeded');
    const statement = this.lookup.db.prepare(sql);
    this.lookupStatements.set(sql, statement);
    return statement;
  }
  inputInventoryProof(): CapturedInputInventoryProof {
    this.assertCurrent();
    return this.currentResult(this.lookup.inputInventoryProof());
  }
  assertComplete(): void {
    this.assertCurrent();
  }
  private pageFilesWhere(
    where: string,
    bindings: Array<string | number>,
    offset: number,
    limit: number,
  ): CapturedPage<CapturedFileHandle> {
    this.assertCurrent();
    limits(offset, limit);
    const total = Number(this.lookupStatement(`SELECT count(*) AS n FROM files f ${where}`).get(...bindings)!.n);
    const entries: CapturedFileHandle[] = [];
    let bytes = 0;
    for (const row of this.lookupStatement(
      `SELECT f.* FROM files f ${where} ORDER BY f.ordinal LIMIT ? OFFSET ?`,
    ).iterate(...bindings, limit, offset)) {
      const file = this.lookup.file(row);
      const size = Buffer.byteLength(JSON.stringify(file));
      if (
        size > SOURCE_PAGE_BYTES - 4096 &&
        !observeGenerationMemoryBound({
          bound: 'transport-bytes',
          scope: 'result',
          operation: 'captured-source-page',
          observedBytes: size,
          limitBytes: SOURCE_PAGE_BYTES - 4096,
        })
      )
        throw new Error('Captured file metadata exceeds page budget');
      if (bytes + size > SOURCE_PAGE_BYTES - 4096 && entries.length > 0) break;
      entries.push(file);
      bytes += size;
    }
    return this.currentResult({
      entries,
      offset,
      total,
      nextOffset: offset + entries.length < total ? offset + entries.length : null,
    });
  }
  pageFiles(offset = 0, limit = 20): CapturedPage<CapturedFileHandle> {
    return this.pageFilesWhere('', [], offset, limit);
  }
  readOwner(componentId: string, offset = 0, limit = 20): CapturedPage<CapturedFileHandle> {
    return this.pageFilesWhere(
      'WHERE f.ordinal IN (SELECT file_ordinal FROM owner_refs WHERE owner=?)',
      [lookupKey(componentId)],
      offset,
      limit,
    );
  }
  fileById(fileId: string): CapturedFileHandle | undefined {
    this.assertCurrent();
    const row = this.lookupStatement('SELECT * FROM files WHERE file_id=? ORDER BY ordinal LIMIT 1').get(
      lookupKey(fileId),
    );
    return this.currentResult(row ? this.lookup.file(row) : undefined);
  }
  firstFileByPath(path: string): CapturedFileHandle | undefined {
    this.assertCurrent();
    const row = this.lookupStatement('SELECT * FROM files WHERE canonical_path=? ORDER BY ordinal LIMIT 1').get(
      lookupKey(canonicalSourceFactPath(path)),
    );
    return this.currentResult(row ? this.lookup.file(row) : undefined);
  }
  firstFileByExactAlias(
    path: string,
    field: 'canonicalPath' | 'displayPath' = 'canonicalPath',
  ): CapturedFileHandle | undefined {
    this.assertCurrent();
    const column = field === 'canonicalPath' ? 'canonical_path' : 'display_path';
    const row = this.lookupStatement(`SELECT * FROM files WHERE ${column}=? ORDER BY ordinal LIMIT 1`).get(
      lookupKey(path),
    );
    return this.currentResult(row ? this.lookup.file(row) : undefined);
  }
  ownerFile(componentId: string, sourcePath?: string): CapturedFileHandle | undefined {
    this.assertCurrent();
    for (const roles of [['definition'], ['binding', 'supplied-source']]) {
      const row = this.lookupStatement(
        `SELECT f.* FROM owner_refs r JOIN owner_roles o USING(file_ordinal,ref_ordinal)
        JOIN files f ON f.ordinal=r.file_ordinal
        WHERE r.owner=? AND o.role IN (${roles.map(() => '?').join(',')}) ORDER BY f.ordinal LIMIT 1`,
      ).get(lookupKey(componentId), ...roles.map(lookupKey));
      if (row) return this.currentResult(this.lookup.file(row));
    }
    if (sourcePath === undefined) return this.currentResult(undefined);
    const row = this.lookupStatement(
      'SELECT * FROM files WHERE canonical_path=? OR display_path=? ORDER BY ordinal LIMIT 1',
    ).get(lookupKey(sourcePath), lookupKey(sourcePath));
    return this.currentResult(row ? this.lookup.file(row) : undefined);
  }
  filesById(fileIds: readonly string[]): Map<string, CapturedFileHandle> {
    this.assertCurrent();
    const files = new Map<string, CapturedFileHandle>();
    for (const row of this.lookupStatement(
      'SELECT * FROM files WHERE file_id IN (SELECT value FROM json_each(?)) ORDER BY ordinal',
    ).iterate(JSON.stringify(fileIds.map(lookupKey)))) {
      const file = this.lookup.file(row);
      if (!files.has(file.fileId)) files.set(file.fileId, file);
    }
    return this.currentResult(files);
  }
  outgoing(fileId: string, offset = 0, limit = 20) {
    return this.edgePage('from_id', fileId, offset, limit, (row) => ({
      outcome: String(row.outcome),
      targetFileId: row.target_id === null ? null : lookupString(row.target_id),
    }));
  }
  importers(fileId: string, offset = 0, limit = 20) {
    return this.edgePage('target_id', fileId, offset, limit, (row) => ({
      outcome: String(row.outcome),
      fromFileId: lookupString(row.from_id),
    }));
  }
  importOutcomes(settled: readonly string[]): Array<{ path: string; outcome: string; pointer: string }> {
    if (this.closed) throw new Error('Captured source reader is closed');
    this.signal?.throwIfAborted();
    return this.lookup.importOutcomes(settled);
  }
  private edgePage<T extends Record<string, unknown>>(
    column: 'from_id' | 'target_id',
    fileId: string,
    offset: number,
    limit: number,
    map: (row: Record<string, unknown>) => T,
  ): CapturedPage<{ ordinal: number; recordId: string } & T> {
    this.assertCurrent();
    limits(offset, limit);
    const total = Number(
      this.lookupStatement(`SELECT count(*) AS n FROM edges WHERE ${column}=?`).get(lookupKey(fileId))!.n,
    );
    const entries: Array<{ ordinal: number; recordId: string } & T> = [];
    let bytes = 0;
    for (const row of this.lookupStatement(
      `SELECT * FROM edges WHERE ${column}=? ORDER BY ordinal LIMIT ? OFFSET ?`,
    ).iterate(lookupKey(fileId), limit, offset)) {
      const entry = { ordinal: Number(row.ordinal), recordId: String(row.record_id), ...map(row) };
      const size = Buffer.byteLength(JSON.stringify(entry));
      if (
        size > SOURCE_PAGE_BYTES - 4096 &&
        !observeGenerationMemoryBound({
          bound: 'transport-bytes',
          scope: 'result',
          operation: 'captured-source-page',
          observedBytes: size,
          limitBytes: SOURCE_PAGE_BYTES - 4096,
        })
      )
        throw new Error('Captured edge metadata exceeds page budget');
      if (bytes + size > SOURCE_PAGE_BYTES - 4096 && entries.length > 0) break;
      entries.push(entry);
      bytes += size;
    }
    return this.currentResult({
      entries,
      offset,
      total,
      nextOffset: offset + entries.length < total ? offset + entries.length : null,
    });
  }
  compilerContext(contextId: string): EvidenceValue | undefined {
    this.assertCurrent();
    const row = this.lookupStatement('SELECT record_id FROM contexts WHERE context_id=? ORDER BY ordinal LIMIT 1').get(
      lookupKey(contextId),
    );
    return this.currentResult(row ? { ref: String(row.record_id) } : undefined);
  }
  referenceLocations(offset = 0, limit = 20): CapturedPage<SourceFactLocation> {
    this.assertCurrent();
    limits(offset, limit);
    const total = Number(this.lookupStatement("SELECT count(*) AS n FROM evidence WHERE kind='usage'").get()!.n);
    const entries: SourceFactLocation[] = [];
    let bytes = 0;
    for (const row of this.lookupStatement(
      "SELECT payload_json FROM evidence WHERE kind='usage' ORDER BY ordinal LIMIT ? OFFSET ?",
    ).iterate(limit, offset)) {
      const size = Buffer.byteLength(String(row.payload_json));
      if (
        size > SOURCE_PAGE_BYTES - 4096 &&
        !observeGenerationMemoryBound({
          bound: 'transport-bytes',
          scope: 'result',
          operation: 'captured-source-page',
          observedBytes: size,
          limitBytes: SOURCE_PAGE_BYTES - 4096,
        })
      )
        throw new Error('Captured reference location exceeds page budget');
      if (bytes + size > SOURCE_PAGE_BYTES - 4096 && entries.length > 0) break;
      entries.push(JSON.parse(String(row.payload_json)) as SourceFactLocation);
      bytes += size;
    }
    return this.currentResult({
      entries,
      offset,
      total,
      nextOffset: offset + entries.length < total ? offset + entries.length : null,
    });
  }
  private pageRows<T>(
    from: string,
    bindings: Array<string | number>,
    select: string,
    offset: number,
    limit: number,
    map: (row: Record<string, unknown>) => T,
    order = 'ordinal',
  ): CapturedPage<T> {
    this.assertCurrent();
    limits(offset, limit);
    const total = Number(this.lookupStatement(`SELECT count(*) AS n ${from}`).get(...bindings)!.n);
    const entries: T[] = [];
    let bytes = 0;
    for (const row of this.lookupStatement(`SELECT ${select} ${from} ORDER BY ${order} LIMIT ? OFFSET ?`).iterate(
      ...bindings,
      limit,
      offset,
    )) {
      const entry = map(row);
      const size = Buffer.byteLength(JSON.stringify(entry));
      if (bytes + size > SOURCE_PAGE_BYTES - 4096 && entries.length > 0) break;
      if (size > SOURCE_PAGE_BYTES - 4096) throw new Error('Captured evidence row exceeds page budget');
      entries.push(entry);
      bytes += size;
    }
    return this.currentResult({
      entries,
      offset,
      total,
      nextOffset: offset + entries.length < total ? offset + entries.length : null,
    });
  }
  private static evidenceEntry(
    row: Record<string, unknown>,
  ): { evidenceKind: string; evidenceOrdinal: number } & Record<string, unknown> {
    return {
      ...(JSON.parse(String(row.payload_json)) as Record<string, unknown>),
      evidenceKind: String(row.kind),
      evidenceOrdinal: Number(row.ordinal),
    };
  }
  componentStories(componentId: string, offset = 0, limit = 20) {
    return this.pageRows(
      "FROM evidence WHERE kind='story' AND owner=?",
      [lookupKey(componentId)],
      'ordinal,kind,payload_json',
      offset,
      limit,
      CapturedSourceReader.evidenceEntry,
    );
  }
  componentUsages(
    componentId: string,
    offset = 0,
    limit = 20,
    {
      kinds,
      includeStories = false,
    }: { kinds?: readonly SourceCompilerReference['kind'][]; includeStories?: boolean } = {},
  ) {
    return this.pageRows(
      [
        "FROM evidence WHERE kind='usage' AND owner=?",
        ...(kinds ? ['AND reference_kind IN (SELECT value FROM json_each(?))'] : []),
        ...(includeStories
          ? []
          : ["AND NOT EXISTS(SELECT 1 FROM evidence s WHERE s.kind='story' AND s.file_ref=evidence.file_ref)"]),
      ].join(' '),
      kinds ? [lookupKey(componentId), JSON.stringify(kinds)] : [lookupKey(componentId)],
      'ordinal,kind,payload_json,reference_kind',
      offset,
      limit,
      (row) =>
        Object.assign(CapturedSourceReader.evidenceEntry(row), {
          referenceKind: String(row.reference_kind) as SourceCompilerReference['kind'],
        }),
    );
  }
  storyPropEvidence(componentId: string, name: string, offset = 0, limit = 20) {
    return this.pageRows(
      "FROM evidence WHERE kind='story' AND owner=? AND (json_type(payload_json,'$.props.'||?) IS NOT NULL OR json_type(payload_json,'$.args.'||?) IS NOT NULL)",
      [lookupKey(componentId), lookupKey(name), lookupKey(name)],
      'ordinal,kind,payload_json',
      offset,
      limit,
      CapturedSourceReader.evidenceEntry,
    );
  }
  evidenceAt(ordinal: number) {
    this.assertCurrent();
    const row = this.lookupStatement(
      'SELECT e.kind AS evidence_kind,e.location_ref,e.payload_json,f.* FROM evidence e LEFT JOIN files f ON f.ordinal=e.file_ref WHERE e.ordinal=?',
    ).get(ordinal);
    if (!row) throw new Error('Unknown evidence ordinal');
    return this.currentResult({
      kind: String(row.evidence_kind),
      payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
      locationRef: row.location_ref === null ? undefined : { ref: String(row.location_ref) },
      file: row.ordinal === null ? undefined : this.lookup.file(row),
    });
  }
  findSymbol(name: string, offset = 0, limit = 20) {
    return this.pageRows(
      `FROM owner_refs r JOIN owner_roles o USING(file_ordinal,ref_ordinal)
        JOIN files f ON f.ordinal=r.file_ordinal WHERE r.name=?`,
      [lookupKey(name)],
      'r.owner,o.role,f.*',
      offset,
      limit,
      (row) => ({ componentId: lookupString(row.owner), role: lookupString(row.role), file: this.lookup.file(row) }),
      'f.ordinal, r.ref_ordinal, o.role',
    );
  }
  ownerFiles(
    componentId: string,
    { roles, offset = 0, limit = 20 }: { roles?: readonly string[]; offset?: number; limit?: number } = {},
  ) {
    const owner = lookupKey(componentId);
    const member =
      roles === undefined
        ? 'SELECT file_ordinal FROM owner_refs WHERE owner=?'
        : `SELECT r.file_ordinal FROM owner_refs r JOIN owner_roles o USING(file_ordinal,ref_ordinal)
          WHERE r.owner=? AND o.role IN (${roles.map(() => '?').join(',')})`;
    return this.pageRows(
      `FROM (SELECT f.*, (SELECT json_group_array(DISTINCT json(o.role)) FROM owner_refs r
          JOIN owner_roles o USING(file_ordinal,ref_ordinal) WHERE r.owner=? AND r.file_ordinal=f.ordinal) AS roles
        FROM files f WHERE f.ordinal IN (${member}))`,
      [owner, owner, ...(roles ?? []).map(lookupKey)],
      '*',
      offset,
      limit,
      (row) => ({ file: this.lookup.file(row), roles: (JSON.parse(String(row.roles)) as string[]).sort() }),
    );
  }
  pathOwners(path: string, { role, offset = 0, limit = 20 }: { role?: string; offset?: number; limit?: number } = {}) {
    const refRoles = 'o.file_ordinal=r.file_ordinal AND o.ref_ordinal=r.ref_ordinal';
    return this.pageRows(
      `FROM (SELECT r.owner, r.name, r.ref_ordinal AS ordinal,
          (SELECT json_group_array(json(o.role)) FROM owner_roles o WHERE ${refRoles}) AS roles
        FROM owner_refs r JOIN files f ON f.ordinal=r.file_ordinal
        WHERE f.canonical_path=?${role === undefined ? '' : ` AND EXISTS(SELECT 1 FROM owner_roles o WHERE ${refRoles} AND o.role=?)`})`,
      [lookupKey(canonicalSourceFactPath(path)), ...(role === undefined ? [] : [lookupKey(role)])],
      'owner,name,roles',
      offset,
      limit,
      (row) => ({
        componentId: lookupString(row.owner),
        name: lookupString(row.name),
        roles: (JSON.parse(String(row.roles)) as string[]).sort(),
      }),
    );
  }
  section(value: EvidenceValue, offset = 0, limit = 20) {
    this.assertCurrent();
    limits(offset, limit);
    this.lookup.assertRecord(value);
    const descriptor = this.codec.descriptor(value);
    const entries: Array<{ key: string; value: EvidenceValue }> = [];
    let total = 0,
      bytes = 0,
      full = false;
    for (const entry of this.codec.entries(value)) {
      const ordinal = total++;
      if (ordinal < offset || entries.length >= limit || full) continue;
      const size = Buffer.byteLength(JSON.stringify(entry));
      if (
        size > SOURCE_PAGE_BYTES - 4096 &&
        !observeGenerationMemoryBound({
          bound: 'transport-bytes',
          scope: 'result',
          operation: 'captured-source-page',
          observedBytes: size,
          limitBytes: SOURCE_PAGE_BYTES - 4096,
        })
      )
        throw new Error('Captured source entry exceeds page budget');
      if (bytes + size > SOURCE_PAGE_BYTES - 4096 && entries.length > 0) {
        full = true;
        continue;
      }
      entries.push(entry);
      bytes += size;
    }
    return this.currentResult({
      recordId: recordId(value),
      kind: descriptor.kind,
      entries,
      total,
      offset,
      nextOffset: offset + entries.length < total ? offset + entries.length : null,
      complete: offset === 0 && entries.length === total,
    });
  }
  describeRecord(id: string) {
    this.assertCurrent();
    const value = { ref: id };
    this.lookup.assertRecord(value);
    return this.currentResult({ ...this.codec.descriptor(value), recordId: id });
  }
  readBoundedRecord(value: EvidenceValue, maximumBytes?: number): unknown {
    this.assertCurrent();
    this.lookup.assertRecord(value);
    return this.currentResult(this.codec.materialize(value, maximumBytes));
  }
  readObservationPage(section: string, offset = 0, limit = 20) {
    this.assertCurrent();
    return this.section(requiredField(this.codec, this.observations, section), offset, limit);
  }
  private fileRoot(file: CapturedFileHandle): EvidenceValue {
    const row = this.lookupStatement('SELECT * FROM files WHERE ordinal=?').get(file.ordinal);
    if (!row || JSON.stringify(this.lookup.file(row)) !== JSON.stringify(file))
      throw new Error('Unadmitted captured file handle');
    return { ref: file.recordId };
  }
  private *textChunks(text: EvidenceValue): Generator<string> {
    if (typeof text === 'string') {
      yield text;
      return;
    }
    if (this.codec.descriptor(text).kind !== 'text') throw new Error('Invalid captured text record');
    for (const entry of this.codec.entries(text)) yield String(entry.value);
  }
  private *ranges(file: CapturedFileHandle) {
    const captured = requiredField(this.codec, this.fileRoot(file), 'captured');
    if (file.kind === 'full')
      yield { ordinal: 0, startLine: 1, endLine: null, text: requiredField(this.codec, captured, 'text') };
    else if (file.kind === 'excerpts')
      for (const entry of this.codec.entries(requiredField(this.codec, captured, 'ranges')))
        yield {
          ordinal: Number(entry.key),
          startLine: Number(this.codec.materialize(requiredField(this.codec, entry.value, 'startLine'))),
          endLine: Number(this.codec.materialize(requiredField(this.codec, entry.value, 'endLine'))),
          text: requiredField(this.codec, entry.value, 'text'),
        };
  }
  readFileChunks(file: CapturedFileHandle, offset = 0, limit = 20): CapturedSourceTextPage {
    this.assertCurrent();
    limits(offset, limit);
    const entries: CapturedSourceTextPage['entries'] = [];
    let total = 0,
      bytes = 0,
      full = false;
    let scannedUnits = 0;
    for (const range of this.ranges(file)) {
      let units = 0,
        line = range.startLine;
      for (const original of this.textChunks(range.text)) {
        scannedUnits += original.length;
        for (let start = 0; start < original.length || start === 0; start += 8192) {
          const text = original.slice(start, start + 8192),
            startLine = line;
          for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
          const entry = {
            rangeOrdinal: range.ordinal,
            startLine,
            endLine: line,
            codeUnitOffset: file.kind === 'full' ? units : null,
            text,
          };
          const ordinal = total++,
            size = Buffer.byteLength(JSON.stringify(entry));
          if (ordinal >= offset && entries.length < limit && !full) {
            if (bytes + size > SOURCE_PAGE_BYTES - 4096) full = true;
            else {
              entries.push(entry);
              bytes += size;
            }
          }
          units += text.length;
          if (original.length === 0) break;
        }
      }
    }
    this.codec.access?.fileScan(file.fileId, file.displayPath, scannedUnits);
    return this.currentResult({
      entries,
      offset,
      total,
      nextOffset: offset + entries.length < total ? offset + entries.length : null,
    });
  }
  readLines(file: CapturedFileHandle, start: number, end: number, maxCodeUnits: number, column = 0): CapturedLinePage {
    this.assertCurrent();
    if (!Number.isSafeInteger(start) || start < 1 || !(end >= start) || !(maxCodeUnits > 0))
      throw new Error('Invalid captured line range');
    if (!Number.isSafeInteger(column) || column < 0) throw new Error('Invalid captured line column');
    const ranges: CapturedLinePage['ranges'] = [];
    let remaining = maxCodeUnits,
      nextLine: number | null = null,
      nextColumn: number | null = null,
      skip = column,
      scannedUnits = 0;
    const emit = (line: number, text: string): boolean => {
      const last = ranges.at(-1);
      const joined = last?.endLine === line - 1;
      const cost = text.length + (joined ? 1 : 0);
      if (cost > remaining) {
        if (ranges.length) nextLine = line;
        else {
          const cut = remaining > 1 && /[\ud800-\udbff]/.test(text[remaining - 1]!) ? remaining - 1 : remaining;
          ranges.push({ startLine: line, endLine: line, text: text.slice(0, cut) });
          nextLine = line;
          nextColumn = (line === start ? column : 0) + cut;
        }
        return false;
      }
      remaining -= cost;
      if (joined && last) {
        last.endLine = line;
        last.text += '\n' + text;
      } else ranges.push({ startLine: line, endLine: line, text });
      return true;
    };
    ranges: for (const range of this.ranges(file)) {
      if (range.startLine > end) break;
      if (range.endLine !== null && range.endLine < start) continue;
      let line = range.startLine,
        current = '';
      for (const chunk of this.textChunks(range.text)) {
        scannedUnits += chunk.length;
        let cursor = 0;
        for (let index = chunk.indexOf('\n'); ; index = chunk.indexOf('\n', cursor)) {
          const stop = index === -1 ? chunk.length : index;
          if (line >= start && current.length <= remaining) {
            const from = line === start ? cursor + Math.min(skip, stop - cursor) : cursor;
            skip -= from - cursor;
            current += chunk.slice(from, Math.min(stop, from + remaining + 1 - current.length));
          }
          if (index === -1) break;
          if (line >= start && !emit(line, current)) break ranges;
          current = '';
          cursor = index + 1;
          if (++line > end) break ranges;
        }
      }
      if (line >= start && !emit(line, current)) break;
    }
    this.codec.access?.fileScan(file.fileId, file.displayPath, scannedUnits);
    return this.currentResult({ ranges, nextLine, nextColumn });
  }
  fullFileBounds(file: CapturedFileHandle): { full: boolean; lines: number; codeUnits: number } {
    this.assertCurrent();
    this.fileRoot(file);
    if (file.kind !== 'full') return this.currentResult({ full: false, lines: 0, codeUnits: 0 });
    const bounds = this.lookup.fullFileBounds(file.ordinal);
    if (bounds) return this.currentResult({ full: true, ...bounds });
    let codeUnits = 0;
    let lines = 1;
    for (const range of this.ranges(file))
      for (const text of this.textChunks(range.text)) {
        codeUnits += text.length;
        for (let offset = text.indexOf('\n'); offset !== -1; offset = text.indexOf('\n', offset + 1)) lines++;
      }
    this.codec.access?.fileScan(file.fileId, file.displayPath, codeUnits);
    return this.currentResult({ full: true, lines, codeUnits });
  }
  lineRange(file: CapturedFileHandle, start: number, end: number): { startLine: number; endLine: number } | undefined {
    this.assertCurrent();
    if (file.kind !== 'full') return this.currentResult(undefined);
    const startLine = this.lineAtOffset(file, start);
    const endLine = this.lineAtOffset(file, end);
    return this.currentResult(startLine && endLine ? { startLine, endLine } : undefined);
  }
  private lineAtOffset(file: CapturedFileHandle, offset: number): number | undefined {
    let starts = this.lineStarts.get(file.recordId);
    if (!starts) {
      starts = [0];
      let units = 0;
      for (const range of this.ranges(file))
        for (const text of this.textChunks(range.text)) {
          for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1))
            starts.push(units + index + 1);
          units += text.length;
        }
      this.lineStarts.set(file.recordId, starts, starts.length * 8 + 64);
    }
    let low = 0;
    let high = starts.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (starts[middle]! <= offset) low = middle + 1;
      else high = middle;
    }
    return low === 0 ? undefined : low;
  }
  bindLocation(location: SourceFactLocation): SourceFactLocation {
    this.assertCurrent();
    const file = location.canonicalPath ? this.firstFileByPath(location.canonicalPath) : undefined;
    const key = JSON.stringify([
      file?.ordinal ?? null,
      location.canonicalPath,
      location.textHash,
      location.startOffset,
      location.endOffset,
      location.startLine,
      location.endLine,
    ]);
    const saved = this.locationBindings.get(key);
    if (file) this.codec.access?.fileBinding(file.fileId, file.displayPath, saved !== undefined);
    if (saved) return this.currentResult({ ...location, ...saved });
    let binding: SourceFactLocation['binding'] = 'unavailable';
    if (file?.kind === 'full' && file.textHash && location.textHash) {
      if (file.textHash !== location.textHash) binding = 'changed';
      else {
        const start = location.startOffset,
          end = location.endOffset;
        if (
          start != null &&
          end != null &&
          Number.isSafeInteger(start) &&
          Number.isSafeInteger(end) &&
          start >= 0 &&
          end >= start
        ) {
          const bounds = this.fullFileBounds(file);
          if (
            end <= bounds.codeUnits &&
            this.lineAtOffset(file, start) === location.startLine &&
            this.lineAtOffset(file, end) === location.endLine
          )
            binding = 'verified';
        }
      }
    }
    const proof = { fileId: file?.fileId ?? null, binding };
    this.locationBindings.set(key, proof, key.length * 2 + (proof.fileId?.length ?? 0) * 2 + 256);
    return this.currentResult({ ...location, ...proof });
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.locationBindings.clear();
    this.lineStarts.clear();
    this.lookupStatements.clear();
    this.sourceCheckStatement = undefined;
    try {
      this.lookup.close();
    } finally {
      this.codec.close();
    }
  }
  drain(): Promise<void> {
    this.close();
    return Promise.resolve();
  }
}

export type SealedCapturedSource = Pick<CapturedSourceReader, 'codec' | 'observations' | 'capture' | 'importOutcomes'>;

export function openCapturedSource(
  db: DatabaseSync,
  sessionId: string,
  expected?: Pick<SourceEvidenceHandle, 'envelopeId' | 'digest' | 'extractionStepId'>,
  options: { storageDirectory?: string; signal?: AbortSignal; persistValidation?: boolean } = {},
):
  | { readiness: 'ready'; authority: CapturedSourceReader }
  | { readiness: 'unavailable'; reason: string; error?: unknown } {
  let authority: CapturedSourceReader | undefined;
  try {
    const step = expected
      ? db
          .prepare(`SELECT id,status FROM steps WHERE id=? AND session_id=? AND command='analyze extract'`)
          .get(expected.extractionStepId, sessionId)
      : db
          .prepare(
            `SELECT id,status FROM steps WHERE session_id=?
      AND command='analyze extract' ORDER BY id DESC LIMIT 1`,
          )
          .get(sessionId);
    if (!step || step.status !== 'complete')
      return { readiness: 'unavailable', reason: 'completed-extraction-step-unavailable' };
    const row = db
      .prepare(
        `SELECT envelope_id,session_id,step_id,digest FROM session_source_envelopes
      WHERE session_id=? AND step_id=?`,
      )
      .get(sessionId, step.id);
    if (!row) return { readiness: 'unavailable', reason: 'saved-source-envelope-unavailable' };
    if (expected && row.envelope_id !== expected.envelopeId)
      return { readiness: 'unavailable', reason: 'completed-step-source-identity-mismatch' };
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_captured_source_roots'").get())
      return { readiness: 'unavailable', reason: 'legacy-source-envelope-requires-admitted-expansion' };
    const root = db
      .prepare('SELECT descriptor_json,current FROM session_captured_source_roots WHERE envelope_id=?')
      .get(row.envelope_id);
    if (!root) return { readiness: 'unavailable', reason: 'legacy-source-envelope-requires-admitted-expansion' };
    if (root.current !== 1) return { readiness: 'unavailable', reason: 'completed-step-source-identity-mismatch' };
    const descriptor = JSON.parse(String(root.descriptor_json)) as CapturedSourceDescriptor;
    if (descriptor.format !== 'captured-source-records')
      return { readiness: 'unavailable', reason: 'saved-source-envelope-corrupt' };
    if (
      descriptor.version !== 1 ||
      !descriptor.handle ||
      descriptor.handle.storageVersion !== 1 ||
      descriptor.handle.envelopeId !== row.envelope_id ||
      descriptor.handle.digest !== row.digest ||
      descriptor.handle.digest !== descriptor.handle.rootRecordId ||
      descriptor.handle.sessionId !== sessionId ||
      descriptor.handle.extractionStepId !== step.id
    )
      return { readiness: 'unavailable', reason: 'saved-source-envelope-corrupt' };
    if (expected && expected.digest !== row.digest)
      return { readiness: 'unavailable', reason: 'completed-step-source-identity-mismatch' };
    countPreparation('sourceOpens');
    authority = preparationOperation('source-open', () => new CapturedSourceReader(db, descriptor, options));
    countPreparation('sourceOpenCompletions');
    authority.assertCurrent();
    return { readiness: 'ready', authority };
  } catch (error) {
    authority?.close();
    options.signal?.throwIfAborted();
    return {
      readiness: 'unavailable',
      reason: error instanceof Error ? error.message : 'saved-source-envelope-corrupt',
      error,
    };
  }
}
