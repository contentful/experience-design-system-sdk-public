import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  beginCapturedSource,
  appendCandidateDigest,
  finalizeCapturedSource,
  openCapturedSource,
} from '../src/session/repositories/source-evidence-store/index.js';
import { ExactSourceCodec } from '../src/session/repositories/source-evidence-store/exact-codec.js';
import { migrateSourceLookup, SourceLookup } from '../src/session/repositories/source-evidence-store/source-lookup.js';
import { SOURCE_VALIDATION_REVISION } from '../src/session/repositories/source-evidence-store/validation-receipt.js';
import { StagedTextDigest } from '../src/session/repositories/source-evidence-store/staged-text.js';
import { warmSourceValidation } from '../../source-analysis/warm-source-validation.js';
import { createCapturedLocationBinder } from '../src/session/repositories/captured-file-lookup.js';
import type { SharedSourceEnvelope } from '../../source-evidence/shared-source.js';
import { createStep, getOrCreateSession, openPipelineDb, updateStep } from '../src/session/repositories/db.js';
import type { CapturedSourceFile, SourceCapture } from '../../steps/extraction/source-evidence/types.js';
import { storedReferenceIndex, type SourceReferenceIndex } from '../../steps/extraction/src/types/source-references.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const root = tmpdir();
const directories: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function setup() {
  const directory = mkdtempSync(join(root, 'source-record-store-'));
  directories.push(directory);
  const db = openPipelineDb(join(directory, 'pipeline.sqlite'));
  databases.push(db);
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const extractionStepId = createStep(db, sessionId, 'analyze extract', {});
  return { directory, db, sessionId, extractionStepId };
}
function file(id: string, owner = 'owner-a', kind: 'full' | 'excerpts' | 'unavailable' = 'full'): CapturedSourceFile {
  const text = 'first\nsecond 😀\nlast\ud800';
  return {
    fileId: id,
    canonicalPath: `/example/${id}.ts`,
    displayPath: `src/${id}.ts`,
    textHash: hash(text),
    captured:
      kind === 'full'
        ? { kind, text }
        : kind === 'excerpts'
          ? { kind, ranges: [{ startLine: 2, endLine: 2, text: 'second 😀' }] }
          : { kind, reason: 'not available' },
    roles: ['definition'],
    componentRefs: owner ? [{ componentId: owner, name: owner, roles: ['definition'] }] : [],
  };
}
function capture(files: CapturedSourceFile[], resolution: SourceCapture['resolution'] = []): SourceCapture {
  const payload = {
    schemaVersion: 1 as const,
    projectRoot: '/example',
    files,
    compilerContexts: [],
    resolution,
    diagnostics: [],
    bounds: {
      limits: {
        maxFiles: null,
        maxFileBytes: 1024 * 1024,
        maxTotalBytes: 1024 * 1024,
        maxImportDepth: 4,
        maxReadAttempts: 100,
        maxResolverProbes: 100,
        maxCaptureMs: 1000,
      },
      used: { files: files.length, captureMs: 123 },
    },
    coverage: 'partial' as const,
    extractionByteBinding: 'unverified' as const,
    captureId: 'capture-example',
  };
  return { ...payload, digest: hash(JSON.stringify(payload)) };
}
function publish(
  source: SourceCapture,
  observations: SharedSourceEnvelope['observations'] = {},
  candidates: Record<string, string> | null = { 'owner-a': hash('bundle-a'), 'owner-b': hash('bundle-b') },
) {
  const context = setup(),
    writer = beginCapturedSource(context.db, { ...context, envelopeId: 'source-example' });
  const descriptor = finalizeCapturedSource(writer, {
    capture: writer.encode(source),
    observations: writer.encode(observations),
    ...(candidates !== null ? { candidateDigests: writer.encode(candidates) } : {}),
    extractionByteBinding: source.extractionByteBinding,
  });
  writer.publish(descriptor, (handle) =>
    updateStep(
      context.db,
      context.extractionStepId,
      'complete',
      {
        sourceEnvelopeId: handle.envelopeId,
        sourceEnvelopeDigest: handle.digest,
        sourceExtractionStepId: String(handle.extractionStepId),
      },
      undefined,
      { withinTransaction: true },
    ),
  );
  const opened = openCapturedSource(context.db, context.sessionId, descriptor.handle);
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  return { ...context, writer, descriptor, authority: opened.authority };
}

describe('captured source record authority', () => {
  it('migrates a legacy store once, removes its catalog and keeps reader results', () => {
    const fixture = publish(capture([file('one'), file('two', 'owner-b'), file('three', 'owner-a', 'excerpts')]));
    const snapshot = (authority: typeof fixture.authority) => {
      const files = authority.pageFiles(0, 100).entries;
      return JSON.stringify([
        authority.inputInventoryProof(),
        files,
        files.map((entry) => authority.fullFileBounds(entry)),
        authority.ownerFile('owner-a'),
        authority.describeRecord(fixture.descriptor.handle.rootRecordId),
      ]);
    };
    const expected = snapshot(fixture.authority);
    fixture.authority.close();
    const index = join(fixture.writer.directory, 'record-index.sqlite');
    chmodSync(index, 0o600);
    const legacy = new DatabaseSync(index);
    legacy.exec(`DROP TABLE input_inventory_proof; DROP TABLE files; DROP TABLE owner_roles;
      DROP TABLE owner_refs; DROP TABLE edges; DROP TABLE contexts; DROP TABLE configs; DROP TABLE evidence;
      DROP TABLE unreachable_records; PRAGMA user_version=1;`);
    legacy.close();
    chmodSync(index, 0o400);
    writeFileSync(join(fixture.writer.directory, 'validated-catalog-v2.sqlite'), '', { mode: 0o400 });
    mkdirSync(join(fixture.writer.directory, '.catalog-interrupted'));
    fixture.db
      .prepare(
        `INSERT INTO session_source_validation_receipts
      SELECT store_id,2,session_id,step_id,descriptor_json,physical_identity,'legacy-catalog'
      FROM session_source_validation_receipts WHERE revision=?`,
      )
      .run(SOURCE_VALIDATION_REVISION);
    fixture.db
      .prepare('DELETE FROM session_source_validation_receipts WHERE revision=?')
      .run(SOURCE_VALIDATION_REVISION);
    const textHashes = vi.spyOn(StagedTextDigest.prototype, 'update');
    try {
      warmSourceValidation({ dbPath: join(fixture.directory, 'pipeline.sqlite'), sessionId: fixture.sessionId });
      const once = textHashes.mock.calls.length;
      expect(once).toBeGreaterThan(0);
      textHashes.mockClear();
      warmSourceValidation({ dbPath: join(fixture.directory, 'pipeline.sqlite'), sessionId: fixture.sessionId });
      const readonly = new DatabaseSync(join(fixture.directory, 'pipeline.sqlite'), { readOnly: true });
      const shared = openCapturedSource(readonly, fixture.sessionId);
      if (shared.readiness !== 'ready') throw new Error(shared.reason);
      expect(snapshot(shared.authority)).toBe(expected);
      shared.authority.close();
      readonly.close();
      const first = openCapturedSource(fixture.db, fixture.sessionId, fixture.descriptor.handle);
      if (first.readiness !== 'ready') throw new Error(first.reason);
      expect(snapshot(first.authority)).toBe(expected);
      first.authority.close();
      expect(textHashes).not.toHaveBeenCalled();
      expect(readdirSync(fixture.writer.directory).sort()).toEqual([
        'manifest.json',
        'record-index.sqlite',
        'records.jsonl',
      ]);
      const second = openCapturedSource(fixture.db, fixture.sessionId, fixture.descriptor.handle);
      if (second.readiness !== 'ready') throw new Error(second.reason);
      expect(snapshot(second.authority)).toBe(expected);
      migrateSourceLookup(fixture.writer.directory, {
        codec: second.authority.codec,
        root: { ref: fixture.descriptor.handle.rootRecordId },
        capture: second.authority.capture,
        observations: second.authority.observations,
      });
      expect(() => second.authority.assertComplete()).not.toThrow();
      second.authority.close();
      expect(textHashes).not.toHaveBeenCalled();
      expect(
        fixture.db
          .prepare('SELECT revision FROM session_source_validation_receipts ORDER BY revision')
          .all()
          .map((row) => row.revision),
      ).toEqual([2, SOURCE_VALIDATION_REVISION]);
    } finally {
      textHashes.mockRestore();
    }
  });
  it('rejects a legacy store whose records changed instead of migrating it', () => {
    const fixture = publish(capture([file('one')]));
    fixture.authority.close();
    const index = join(fixture.writer.directory, 'record-index.sqlite');
    chmodSync(index, 0o600);
    const legacy = new DatabaseSync(index);
    legacy.exec('DROP TABLE files; PRAGMA user_version=1;');
    legacy.close();
    chmodSync(index, 0o400);
    const records = join(fixture.writer.directory, 'records.jsonl');
    chmodSync(records, 0o600);
    const bytes = readFileSync(records);
    bytes[bytes.indexOf(Buffer.from('second'))] = 'S'.charCodeAt(0);
    writeFileSync(records, bytes);
    expect(openCapturedSource(fixture.db, fixture.sessionId, fixture.descriptor.handle).readiness).toBe('unavailable');
    const check = new DatabaseSync(index, { readOnly: true });
    expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(1);
    check.close();
  });
  it('rejects lookup mutation, rebuilds it on reopen and makes persisted validation receipts immutable', () => {
    const fixture = publish(capture([file('one')]));
    try {
      expect(() =>
        fixture.db.prepare('UPDATE session_source_validation_receipts SET physical_identity=?').run('fake'),
      ).toThrow('immutable');
      const path = join(fixture.writer.directory, 'record-index.sqlite');
      chmodSync(path, 0o600);
      const mutable = new DatabaseSync(path);
      try {
        mutable.exec('DELETE FROM files');
      } finally {
        mutable.close();
      }
      expect(() => fixture.authority.assertComplete()).toThrow('physical identity');
      const reopened = openCapturedSource(fixture.db, fixture.sessionId);
      if (reopened.readiness !== 'ready') throw new Error(reopened.reason);
      expect(reopened.authority.pageFiles().entries.map((entry) => entry.fileId)).toEqual(['one']);
      reopened.authority.close();
    } finally {
      fixture.authority.close();
    }
  });
  it('deletes store directories of deleted sessions before the next capture', () => {
    const removed = publish(capture([file('one')]));
    removed.authority.close();
    mkdirSync(join(removed.writer.directory, '.catalog-interrupted'));
    const kept = getOrCreateSession(removed.db, 'new', undefined, { command: 'analyze extract' }).sessionId;
    const keptStep = createStep(removed.db, kept, 'analyze extract', {});
    const inFlight = beginCapturedSource(removed.db, {
      sessionId: kept,
      extractionStepId: keptStep,
    });
    removed.db.prepare('DELETE FROM sessions WHERE id = ?').run(removed.sessionId);
    expect(existsSync(removed.writer.directory)).toBe(true);
    const next = getOrCreateSession(removed.db, 'new', undefined, { command: 'analyze extract' }).sessionId;
    const writer = beginCapturedSource(removed.db, {
      sessionId: next,
      extractionStepId: createStep(removed.db, next, 'analyze extract', {}),
    });
    try {
      expect(existsSync(removed.writer.directory)).toBe(false);
      expect(existsSync(inFlight.directory)).toBe(true);
      expect(removed.db.prepare('SELECT count(*) AS n FROM session_captured_source_garbage').get()!.n).toBe(0);
    } finally {
      writer.abort();
      inFlight.abort();
    }
  });

  it('starts the next capture when a deleted session store cannot be removed, and retries the removal later', () => {
    const removed = publish(capture([file('one')]));
    removed.authority.close();
    removed.db.prepare('DELETE FROM sessions WHERE id = ?').run(removed.sessionId);
    chmodSync(removed.writer.directory, 0o500);
    const garbage = () => removed.db.prepare('SELECT count(*) AS n FROM session_captured_source_garbage').get()!.n;
    const begin = () => {
      const sessionId = getOrCreateSession(removed.db, 'new', undefined, { command: 'analyze extract' }).sessionId;
      return beginCapturedSource(removed.db, {
        sessionId,
        extractionStepId: createStep(removed.db, sessionId, 'analyze extract', {}),
      });
    };
    const blocked = begin();
    try {
      expect(existsSync(removed.writer.directory)).toBe(true);
      expect(garbage()).toBe(1);
    } finally {
      blocked.abort();
      chmodSync(removed.writer.directory, 0o700);
    }
    const retried = begin();
    try {
      expect(existsSync(removed.writer.directory)).toBe(false);
      expect(garbage()).toBe(0);
    } finally {
      retried.abort();
    }
  });

  it('keeps store directories while their session remains', () => {
    const fixture = publish(capture([file('one')]));
    fixture.authority.close();
    const next = getOrCreateSession(fixture.db, 'new', undefined, { command: 'analyze extract' }).sessionId;
    const writer = beginCapturedSource(fixture.db, {
      sessionId: next,
      extractionStepId: createStep(fixture.db, next, 'analyze extract', {}),
    });
    try {
      expect(existsSync(fixture.writer.directory)).toBe(true);
      const reopened = openCapturedSource(fixture.db, fixture.sessionId, fixture.descriptor.handle);
      expect(reopened.readiness).toBe('ready');
      if (reopened.readiness === 'ready') reopened.authority.close();
    } finally {
      writer.abort();
    }
  });

  it('reopens without a receipt without using the system temporary directory', () => {
    vi.stubEnv('TMPDIR', join(root, 'missing-temporary-directory'));
    try {
      const fixture = publish(capture([file('one')]));
      fixture.authority.close();
      fixture.db.prepare('DELETE FROM session_source_validation_receipts').run();
      const reopened = openCapturedSource(fixture.db, fixture.sessionId, fixture.descriptor.handle, {
        persistValidation: true,
      });
      expect(reopened.readiness).toBe('ready');
      if (reopened.readiness === 'ready') reopened.authority.close();
      expect(readdirSync(fixture.writer.directory).sort()).toEqual([
        'manifest.json',
        'record-index.sqlite',
        'records.jsonl',
      ]);
      expect(fixture.db.prepare('SELECT count(*) AS n FROM session_source_validation_receipts').get()!.n).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('revalidates an unchanged capture after a physical identity change and replaces its receipt', () => {
    const fixture = publish(capture([file('one'), file('two', 'owner-b')]));
    fixture.authority.close();
    const receipt = () =>
      String(fixture.db.prepare('SELECT physical_identity AS p FROM session_source_validation_receipts').get()!.p);
    const before = receipt();
    const records = join(fixture.writer.directory, 'records.jsonl');
    chmodSync(records, 0o600);
    chmodSync(records, 0o400);
    const readonly = new DatabaseSync(join(fixture.directory, 'pipeline.sqlite'), { readOnly: true });
    try {
      const other = openCapturedSource(readonly, fixture.sessionId, fixture.descriptor.handle);
      expect(other.readiness).toBe('ready');
      if (other.readiness === 'ready') other.authority.close();
    } finally {
      readonly.close();
    }
    expect(receipt()).toBe(before);
    const reopened = openCapturedSource(fixture.db, fixture.sessionId, fixture.descriptor.handle);
    expect(reopened.readiness).toBe('ready');
    if (reopened.readiness === 'ready') {
      expect(reopened.authority.readOwner('owner-b').entries.map((entry) => entry.fileId)).toEqual(['two']);
      reopened.authority.close();
    }
    expect(receipt()).not.toBe(before);
    const digest = vi.spyOn(ExactSourceCodec.prototype, 'digest');
    try {
      const again = openCapturedSource(fixture.db, fixture.sessionId, fixture.descriptor.handle);
      expect(again.readiness).toBe('ready');
      if (again.readiness === 'ready') again.authority.close();
      expect(digest.mock.calls.filter(([, omit]) => omit === undefined)).toHaveLength(0);
    } finally {
      digest.mockRestore();
    }
  });
  it('marks orphaned records and records reachable only through them as unreachable', () => {
    const context = setup();
    const writer = beginCapturedSource(context.db, context);
    const source = capture([file('one')]);
    const shared = writer.encode({ shared: 'kept' });
    const only = writer.encode({ only: 'orphan' });
    const orphan = writer.object([
      { key: 'shared', value: shared },
      { key: 'only', value: only },
    ]);
    const observations = writer.object([
      { key: 'rejected', value: writer.array([]) },
      { key: 'kept', value: shared },
    ]);
    const descriptor = finalizeCapturedSource(writer, {
      capture: writer.encode(source),
      observations,
      extractionByteBinding: source.extractionByteBinding,
    });
    const index = join(writer.directory, 'record-index.sqlite');
    const unreachable = () => {
      const db = new DatabaseSync(index, { readOnly: true });
      try {
        return db
          .prepare('SELECT id FROM unreachable_records ORDER BY id')
          .all()
          .map((row) => row.id);
      } finally {
        db.close();
      }
    };
    const sealed = unreachable();
    expect(sealed).toEqual([orphan, only].map((value) => (value as { ref: string }).ref).sort());
    const codec = new ExactSourceCodec(writer.directory);
    const rootValue = { ref: descriptor.handle.rootRecordId };
    const parts = {
      codec,
      root: rootValue,
      capture: codec.field(rootValue, 'capture')!,
      observations: codec.field(rootValue, 'observations')!,
    };
    chmodSync(index, 0o600);
    const stale = new DatabaseSync(index);
    stale.exec('PRAGMA user_version=1');
    stale.close();
    chmodSync(index, 0o400);
    migrateSourceLookup(writer.directory, parts);
    codec.close();
    expect(unreachable()).toEqual(sealed);
  });
  it('skips children missing from the reference counts when releasing orphans', () => {
    const context = setup();
    const writer = beginCapturedSource(context.db, context);
    const source = capture([file('one')]);
    const only = writer.encode({ only: 'orphan' });
    const orphan = writer.object([{ key: 'only', value: only }]);
    const descriptor = finalizeCapturedSource(writer, {
      capture: writer.encode(source),
      observations: writer.object([{ key: 'rejected', value: writer.array([]) }]),
      extractionByteBinding: source.extractionByteBinding,
    });
    const index = join(writer.directory, 'record-index.sqlite');
    const codec = new ExactSourceCodec(writer.directory);
    const rootValue = { ref: descriptor.handle.rootRecordId };
    const references = new Map<string, number>();
    chmodSync(index, 0o600);
    const stale = new DatabaseSync(index);
    stale.exec('PRAGMA user_version=1');
    stale.close();
    chmodSync(index, 0o400);
    migrateSourceLookup(writer.directory, {
      codec,
      root: rootValue,
      capture: codec.field(rootValue, 'capture')!,
      observations: codec.field(rootValue, 'observations')!,
      reachability: { orphans: [(orphan as { ref: string }).ref], references },
    });
    codec.close();
    expect([...references.values()].some(Number.isNaN)).toBe(false);
    expect(references.has((only as { ref: string }).ref)).toBe(false);
  });
  it('refuses a store sealed with the expanded envelope digest without rewriting it', () => {
    const fixture = publish(capture([file('one'), file('two', 'owner-b')]));
    fixture.authority.close();
    const { handle } = fixture.descriptor;
    const codec = new ExactSourceCodec(fixture.writer.directory);
    const legacy = codec.digest({ ref: handle.rootRecordId });
    codec.close();
    expect(legacy).not.toBe(handle.rootRecordId);
    const old = JSON.stringify({ ...fixture.descriptor, handle: { ...handle, digest: legacy } });
    const triggers = fixture.db
      .prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE '%immutable'")
      .all();
    for (const { name } of triggers) fixture.db.exec(`DROP TRIGGER ${String(name)}`);
    fixture.db.prepare('UPDATE session_source_envelopes SET digest=?,payload_json=?').run(legacy, old);
    fixture.db.prepare('UPDATE session_captured_source_roots SET descriptor_json=?').run(old);
    fixture.db.prepare('UPDATE session_source_validation_receipts SET descriptor_json=?').run(old);
    fixture.db
      .prepare(`UPDATE steps SET outputs=json_set(outputs,'$.sourceEnvelopeDigest',?) WHERE id=?`)
      .run(legacy, fixture.extractionStepId);
    for (const { sql } of triggers) fixture.db.exec(String(sql));
    const rows = () => ({
      envelope: fixture.db.prepare('SELECT digest,payload_json FROM session_source_envelopes').get(),
      root: fixture.db.prepare('SELECT descriptor_json,current FROM session_captured_source_roots').get(),
    });
    const before = rows();
    expect(openCapturedSource(fixture.db, fixture.sessionId, { ...handle, digest: legacy })).toEqual({
      readiness: 'unavailable',
      reason: 'saved-source-envelope-corrupt',
    });
    expect(openCapturedSource(fixture.db, fixture.sessionId)).toEqual({
      readiness: 'unavailable',
      reason: 'saved-source-envelope-corrupt',
    });
    expect(rows()).toEqual(before);
  });
  it('verifies and indexes once at sealing, then reuses the proof through three later opens', () => {
    const digest = vi.spyOn(ExactSourceCodec.prototype, 'digest');
    let current: ReturnType<typeof publish> | undefined;
    try {
      current = publish(capture([file('one'), file('two', 'owner-b')]));
      current.authority.close();
      const reopened = openCapturedSource(current.db, current.sessionId, current.descriptor.handle);
      expect(reopened.readiness).toBe('ready');
      if (reopened.readiness === 'ready') {
        expect(reopened.authority.readOwner('owner-b').entries.map((entry) => entry.fileId)).toEqual(['two']);
        reopened.authority.close();
      }
      expect(digest.mock.calls.filter(([, omit]) => omit === undefined)).toHaveLength(0);
      expect(digest.mock.calls.filter(([, omit]) => omit === 'digest')).toHaveLength(1);
    } finally {
      current?.authority.close();
      digest.mockRestore();
    }
  });
  it('retains native candidate dictionary order, special keys and optional absence', () => {
    const context = setup(),
      writer = beginCapturedSource(context.db, context),
      entries = ['10', '2', 'owner-z', '__proto__'].map((key) => [key, hash(key)] as const);
    for (const [key, digest] of entries) appendCandidateDigest(writer, key, digest);
    const candidates = writer.collection('candidateDigests', 'object');
    writer.finalize({
      capture: writer.encode(capture([file('one')])),
      observations: writer.encode({}),
      candidateDigests: candidates,
      extractionByteBinding: 'unverified',
    });
    const codec = new ExactSourceCodec(writer.directory);
    try {
      expect([...codec.entries(candidates)].map((entry) => entry.key)).toEqual(
        Object.keys(Object.fromEntries(entries)),
      );
      expect(codec.digest(candidates)).toBe(hash(JSON.stringify(Object.fromEntries(entries))));
    } finally {
      codec.close();
      writer.abort();
    }
  });
  it('terminates bounded file/text pages without dropping ordinals and rejects invalid page budgets', () => {
    const files = Array.from({ length: 120 }, (_, ordinal) => ({
      ...file(String(ordinal)),
      displayPath: `src/${'x'.repeat(1024)}/${ordinal}.ts`,
    }));
    const text = '😀\n'.repeat(32768);
    files[0] = { ...files[0]!, textHash: hash(text), captured: { kind: 'full', text } };
    const fixture = publish(capture(files));
    try {
      let offset: number | null = 0;
      const ordinals: number[] = [];
      while (offset !== null) {
        const page = fixture.authority.pageFiles(offset, 100);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(64 * 1024);
        ordinals.push(...page.entries.map((entry) => entry.ordinal));
        offset = page.nextOffset;
      }
      expect(ordinals).toEqual(files.map((_, ordinal) => ordinal));
      offset = 0;
      let recovered = '';
      while (offset !== null) {
        const page = fixture.authority.readFileChunks(fixture.authority.fileById('0')!, offset, 100);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(64 * 1024);
        recovered += page.entries.map((entry) => entry.text).join('');
        offset = page.nextOffset;
      }
      expect(recovered).toBe(text);
      expect(fixture.authority.pageFiles(120, 100).entries).toEqual([]);
      expect(() => fixture.authority.pageFiles(-1)).toThrow('page bounds');
      expect(() => fixture.authority.readOwner('owner-a', 0, 101)).toThrow('page bounds');
      expect(() => fixture.authority.readBoundedRecord(fixture.authority.capture, 8 * 1024 * 1024 + 1)).toThrow(
        'unit budget',
      );
    } finally {
      fixture.authority.close();
    }
  });
  it('fences unrequested data mutation during a page and rejects index/manifest metadata changes on reopen', () => {
    const fixture = publish(capture([file('one'), file('two', 'owner-b')]));
    const records = join(fixture.writer.directory, 'records.jsonl');
    const original = SourceLookup.prototype.file;
    let mutated = false;
    const guard = vi.spyOn(SourceLookup.prototype, 'file').mockImplementation(function (this: SourceLookup, row) {
      const saved = original.call(this, row);
      if (!mutated) {
        mutated = true;
        chmodSync(records, 0o600);
        const bytes = readFileSync(records);
        const marker = bytes.indexOf(Buffer.from('owner-b'));
        bytes[marker + 6] = 'c'.charCodeAt(0);
        writeFileSync(records, bytes);
      }
      return saved;
    });
    try {
      expect(() => fixture.authority.readOwner('owner-a')).toThrow('physical identity');
    } finally {
      guard.mockRestore();
      fixture.authority.close();
    }
    for (const kind of ['manifest', 'index']) {
      const next = publish(capture([file('one')]));
      try {
        if (kind === 'manifest') {
          const manifest = join(next.writer.directory, 'manifest.json');
          chmodSync(manifest, 0o600);
          const value = JSON.parse(readFileSync(manifest, 'utf8'));
          value.recordCount++;
          writeFileSync(manifest, JSON.stringify(value));
        } else {
          const index = join(next.writer.directory, 'record-index.sqlite');
          chmodSync(index, 0o600);
          const db = new DatabaseSync(index);
          try {
            db.prepare('UPDATE records SET count=count+1 WHERE id=?').run(next.descriptor.handle.rootRecordId);
          } finally {
            db.close();
          }
        }
        expect(() => next.authority.assertComplete()).toThrow('physical identity');
        expect(openCapturedSource(next.db, next.sessionId).readiness).toBe('unavailable');
      } finally {
        next.authority.close();
      }
    }
  });
  it('admits the complete root once and keeps repeated page statement metadata bounded', () => {
    const fixture = publish(capture([file('one'), file('two', 'owner-b')]));
    const digest = vi.spyOn(fixture.authority.codec, 'digest'),
      prepare = vi.spyOn(fixture.db, 'prepare');
    try {
      for (let iteration = 0; iteration < 100; iteration++) {
        expect(fixture.authority.readOwner('owner-a').entries).toHaveLength(1);
      }
      expect(digest).not.toHaveBeenCalled();
      expect(prepare.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      digest.mockRestore();
      prepare.mockRestore();
      fixture.authority.close();
    }
  });
  it('never reads or measures legacy source JSON or completed-step outputs during paged admission', () => {
    const fixture = publish(capture([file('one')]));
    const prepare = fixture.db.prepare.bind(fixture.db);
    const guard = vi.spyOn(fixture.db, 'prepare').mockImplementation((sql) => {
      if (/\b(payload_json|outputs)\b/.test(sql)) throw new Error('indivisible legacy column read');
      return prepare(sql);
    });
    try {
      const opened = openCapturedSource(fixture.db, fixture.sessionId);
      if (opened.readiness !== 'ready') throw new Error(opened.reason);
      try {
        expect(opened.authority.pageFiles().entries).toHaveLength(1);
      } finally {
        opened.authority.close();
      }
    } finally {
      guard.mockRestore();
      fixture.authority.close();
    }
  });
  it('invalidates changed completed-step source identity and preserves immutable compact locators', () => {
    const fixture = publish(capture([file('one')]));
    try {
      expect(() => fixture.db.prepare('UPDATE session_captured_source_roots SET descriptor_json=?').run('{}')).toThrow(
        'immutable',
      );
      updateStep(fixture.db, fixture.extractionStepId, 'complete', {
        sourceEnvelopeId: fixture.descriptor.handle.envelopeId,
        sourceEnvelopeDigest: hash('changed'),
        sourceExtractionStepId: String(fixture.extractionStepId),
      });
      expect(() => fixture.authority.assertComplete()).toThrow('Stale');
      expect(openCapturedSource(fixture.db, fixture.sessionId).readiness).toBe('unavailable');
      expect(() => fixture.db.prepare('UPDATE session_captured_source_roots SET current=1').run()).toThrow('immutable');
    } finally {
      fixture.authority.close();
    }
  });
  it('preserves surrogate and NUL metadata identities through disk lookup', () => {
    const original = file('one\ud800', 'owner\udfff');
    original.displayPath = 'alias\0\ud800.ts';
    const fixture = publish(capture([original]));
    try {
      const saved = fixture.authority.readOwner('owner\udfff').entries[0]!;
      expect(saved.fileId).toBe(original.fileId);
      expect(saved.canonicalPath).toBe(original.canonicalPath);
      expect(saved.displayPath).toBe(original.displayPath);
      expect(fixture.authority.firstFileByPath(original.canonicalPath)).toEqual(saved);
      expect(fixture.authority.fileById(original.fileId)).toEqual(saved);
    } finally {
      fixture.authority.close();
    }
  });
  it('includes unselected-owner global reference locations and roleless owner membership', () => {
    const first = file('one');
    first.componentRefs[0]!.roles = [];
    const second = file('two', 'owner-b');
    const location = {
      fileId: second.fileId,
      canonicalPath: second.canonicalPath,
      textHash: second.textHash,
      startLine: 1,
      endLine: 1,
      startOffset: 0,
      endOffset: 1,
      binding: 'verified' as const,
    };
    const identity = `${location.canonicalPath}:${location.textHash}:0:1`;
    const reference = {
      id: `${identity}:value`,
      kind: 'value',
      location,
      expression: 'example',
      owner: null,
      ancestors: [],
      conditions: [],
      targets: [],
      inputs: [],
      history: [],
      arguments: [],
      reasons: ['unresolved'],
    };
    const index = {
      schemaVersion: 1,
      semantics: 'lexical-reference-observations',
      componentDeclarationId: identity,
      declaration: location,
      files: [],
      references: [reference],
      summaries: [],
      omissions: [],
      coverage: 'partial',
      limits: { maxNodes: 100, maxReferences: 100, maxDepth: 10 },
      used: { nodes: 1, references: 1, files: 0, depth: 0 },
    };
    const fixture = publish(capture([first, second]), {
      referenceIndexes: [storedReferenceIndex(index as SourceReferenceIndex, 'owner-a').index],
    });
    try {
      expect(fixture.authority.readOwner('owner-a').entries.map((entry) => entry.fileId)).toEqual(['one']);
      expect(fixture.authority.readObservationPage('referenceIndexes').total).toBe(1);
    } finally {
      fixture.authority.close();
    }
  });
  it('pages the usages of one component by component id through the owner index', () => {
    const files = [file('one'), file('two', 'owner-b')];
    const at = (target: CapturedSourceFile, start: number) => ({
      fileId: target.fileId,
      canonicalPath: target.canonicalPath,
      textHash: target.textHash,
      startLine: 1,
      endLine: 1,
      startOffset: start,
      endOffset: start + 1,
      binding: 'verified' as const,
    });
    const identity = (location: ReturnType<typeof at>) =>
      `${location.canonicalPath}:${location.textHash}:${location.startOffset}:${location.endOffset}`;
    const index = (
      componentId: string,
      declaration: ReturnType<typeof at>,
      uses: ReturnType<typeof at>[],
      kinds: string[] = [],
      untargeted: ReturnType<typeof at>[] = [],
    ) =>
      storedReferenceIndex(
        {
          schemaVersion: 1,
          semantics: 'lexical-reference-observations',
          componentDeclarationId: identity(declaration),
          declaration,
          files: [],
          references: [
            ...uses.map((location, position) => ({
              id: `${identity(location)}:${kinds[position] ?? 'value'}`,
              kind: kinds[position] ?? 'value',
              location,
              expression: 'example',
              owner: null,
              ancestors: [],
              conditions: [],
              targets: [{ declarationId: identity(declaration), location: declaration, conditions: [] }],
              inputs: [],
              history: [],
              arguments: [],
              reasons: [],
            })),
            ...untargeted.map((location, position) => ({
              id: `${identity(location)}:${position ? 'jsx' : 'call'}`,
              kind: position ? 'jsx' : 'call',
              location,
              expression: 'example',
              owner: null,
              ancestors: [],
              conditions: [],
              targets: [],
              inputs: [],
              history: [],
              arguments: [],
              reasons: ['target-unresolved'],
            })),
          ],
          summaries: [],
          omissions: [],
          coverage: 'partial',
          limits: { maxNodes: 100, maxReferences: 100, maxDepth: 10 },
          used: { nodes: 1, references: uses.length + untargeted.length, files: 0, depth: 0 },
        } as SourceReferenceIndex,
        componentId,
      ).index;
    const buttonUses = [at(files[1]!, 4), at(files[1]!, 8), at(files[0]!, 6)];
    const stories = { includeStories: true };
    const fixture = publish(capture(files), {
      referenceIndexes: [
        index('button', at(files[0]!, 0), buttonUses, ['jsx', 'value', 'call'], [at(files[0]!, 10), at(files[0]!, 12)]),
        index('card', at(files[1]!, 0), [at(files[0]!, 2)]),
      ],
      storyEvidence: [
        {
          componentId: 'card',
          schemaVersion: 1,
          kind: 'story',
          files: [
            {
              path: files[1]!.canonicalPath,
              textHash: files[1]!.textHash,
              title: 'Card',
              args: {},
              decorators: 0,
              meta: true,
            },
          ],
          stories: [{ file: 0, exportName: 'Primary', args: {} }],
          usages: [],
          omissions: [],
        },
      ],
    });
    const prepared = vi.spyOn(DatabaseSync.prototype, 'prepare');
    let queries: string[];
    let renders: ReturnType<typeof fixture.authority.componentUsages>;
    try {
      const first = fixture.authority.componentUsages('button', 0, 2, stories);
      expect(first).toMatchObject({ offset: 0, total: 3, nextOffset: 2 });
      expect(first.entries).toEqual(
        buttonUses.slice(0, 2).map((location, ordinal) => ({
          ...location,
          evidenceKind: 'usage',
          evidenceOrdinal: ordinal,
          referenceKind: ['jsx', 'value'][ordinal],
        })),
      );
      expect(fixture.authority.componentUsages('button', 2, 2, stories)).toMatchObject({
        entries: [{ ...buttonUses[2], evidenceKind: 'usage', evidenceOrdinal: 2, referenceKind: 'call' }],
        nextOffset: null,
      });
      expect(
        fixture.authority.componentUsages('card', 0, 20, stories).entries.map((entry) => entry.startOffset),
      ).toEqual([2]);
      expect(fixture.authority.componentUsages('missing')).toEqual({
        entries: [],
        offset: 0,
        total: 0,
        nextOffset: null,
      });
      renders = fixture.authority.componentUsages('button', 0, 1, { ...stories, kinds: ['jsx', 'call'] });
      expect(renders).toMatchObject({ total: 2, nextOffset: 1 });
      expect(renders.entries).toEqual([
        { ...buttonUses[0], evidenceKind: 'usage', evidenceOrdinal: 0, referenceKind: 'jsx' },
      ]);
      expect(
        fixture.authority
          .componentUsages('button', 1, 1, { ...stories, kinds: ['jsx', 'call'] })
          .entries.map((entry) => entry.evidenceOrdinal),
      ).toEqual([2]);
      expect(
        fixture.authority
          .componentUsages('button', 0, 20, { ...stories, kinds: ['jsx', 'call'] })
          .entries.map((entry) => entry.startOffset),
      ).toEqual([4, 6]);
      expect(
        fixture.authority.readBoundedRecord(
          fixture.authority.readObservationPage('referenceIndexes').entries[0]!.value,
        ),
      ).toMatchObject({ references: { length: 5 } });
      expect(fixture.authority.componentUsages('button', 0, 20, { ...stories, kinds: ['import'] })).toMatchObject({
        entries: [],
        total: 0,
      });
      expect(fixture.authority.componentStories('button')).toMatchObject({ entries: [], total: 0 });
      const withoutStories = fixture.authority.componentUsages('button');
      expect(withoutStories).toMatchObject({ total: 1, nextOffset: null });
      expect(withoutStories.entries).toEqual([
        { ...buttonUses[2], evidenceKind: 'usage', evidenceOrdinal: 2, referenceKind: 'call' },
      ]);
      expect(
        fixture.authority.componentUsages('button', 0, 20, { kinds: ['jsx'], includeStories: false }),
      ).toMatchObject({ entries: [], total: 0 });
      expect(fixture.authority.componentUsages('card', 0, 20, { includeStories: false }).total).toBe(1);
      expect(fixture.authority.readObservationPage('referenceIndexes').total).toBe(2);
      queries = [
        ...new Set(
          prepared.mock.calls.map(([sql]) => sql).filter((sql) => /kind='(usage|story)' AND owner=\?/.test(sql)),
        ),
      ];
    } finally {
      prepared.mockRestore();
      fixture.authority.close();
    }
    expect(queries).toHaveLength(10);
    const lookup = new DatabaseSync(join(fixture.writer.directory, 'record-index.sqlite'), { readOnly: true });
    try {
      expect(lookup.prepare('PRAGMA user_version').get()!.user_version).toBe(9);
      for (const sql of queries) {
        const filtered = sql.includes('json_each');
        const stories = sql.includes('NOT EXISTS');
        const plan = lookup
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...['"button"', ...(filtered ? ['["jsx"]'] : []), ...(sql.includes('LIMIT') ? [20, 0] : [])])
          .map((row) => String(row.detail));
        expect(plan[0]).toMatch(/^SEARCH evidence USING (COVERING )?INDEX evidence_owner \(kind=\? AND owner=\?\)$/);
        expect(plan.filter((detail) => /TEMP B-TREE|^SCAN evidence/.test(detail))).toEqual([]);
        if (stories) expect(plan).toContain('SEARCH s USING COVERING INDEX evidence_file (kind=? AND file_ref=?)');
        if (!filtered && !stories) expect(plan).toHaveLength(1);
      }
    } finally {
      lookup.close();
    }
    const path = join(fixture.writer.directory, 'record-index.sqlite');
    chmodSync(path, 0o600);
    const old = new DatabaseSync(path);
    old.exec(`ALTER TABLE evidence DROP COLUMN reference_kind;
      INSERT INTO evidence VALUES(99,'usage','"button"',NULL,NULL,'{}');
      PRAGMA user_version=8;`);
    old.close();
    chmodSync(path, 0o400);
    const reopened = openCapturedSource(fixture.db, fixture.sessionId, fixture.descriptor.handle);
    if (reopened.readiness !== 'ready') throw new Error(reopened.reason);
    try {
      expect(reopened.authority.componentUsages('button', 0, 1, { ...stories, kinds: ['jsx', 'call'] })).toEqual(
        renders,
      );
      expect(reopened.authority.componentUsages('button', 0, 20, stories)).toMatchObject({ total: 3 });
    } finally {
      reopened.authority.close();
    }
    const rebuilt = new DatabaseSync(path, { readOnly: true });
    try {
      expect(rebuilt.prepare('PRAGMA user_version').get()!.user_version).toBe(9);
    } finally {
      rebuilt.close();
    }
  });
  it('lists the components in one file with their roles, filtered by role, through indexes only', () => {
    const defining = file('defining');
    defining.componentRefs = [{ componentId: 'button', name: 'Button', roles: ['definition'] }];
    const applying = file('applying');
    applying.componentRefs = [
      { componentId: 'card', name: 'Card', roles: ['definition'] },
      { componentId: 'button', name: 'Button', roles: ['application', 'reference'] },
      { componentId: 'unused', name: 'Unused', roles: [] },
    ];
    const fixture = publish(capture([defining, applying]));
    const prepared = vi.spyOn(DatabaseSync.prototype, 'prepare');
    try {
      expect(fixture.authority.pathOwners('/example/defining.ts').entries).toEqual([
        { componentId: 'button', name: 'Button', roles: ['definition'] },
      ]);
      expect(fixture.authority.pathOwners('/example/applying.ts').entries).toEqual([
        { componentId: 'card', name: 'Card', roles: ['definition'] },
        { componentId: 'button', name: 'Button', roles: ['application', 'reference'] },
        { componentId: 'unused', name: 'Unused', roles: [] },
      ]);
      expect(fixture.authority.pathOwners('/example/applying.ts', { role: 'definition' })).toMatchObject({
        entries: [{ componentId: 'card', name: 'Card', roles: ['definition'] }],
        total: 1,
      });
      expect(fixture.authority.pathOwners('/example/applying.ts', { role: 'application' }).entries).toEqual([
        { componentId: 'button', name: 'Button', roles: ['application', 'reference'] },
      ]);
      expect(fixture.authority.pathOwners('/example/defining.ts', { role: 'application' })).toMatchObject({
        entries: [],
        total: 0,
      });
      expect(fixture.authority.pathOwners('/example/missing.ts')).toMatchObject({ entries: [], total: 0 });
      expect(fixture.authority.pathOwners('/example/applying.ts', { offset: 1, limit: 1 })).toMatchObject({
        entries: [{ componentId: 'button' }],
        total: 3,
        nextOffset: 2,
      });
      expect(() => fixture.authority.pathOwners('/example/applying.ts', { limit: 101 })).toThrow('page bounds');
      const queries = [
        ...new Set(
          prepared.mock.calls.map(([sql]) => sql).filter((sql) => sql.startsWith('SELECT owner,name,roles FROM')),
        ),
      ];
      expect(queries).toHaveLength(2);
      prepared.mockRestore();
      const index = new DatabaseSync(join(fixture.writer.directory, 'record-index.sqlite'), { readOnly: true });
      try {
        expect(index.prepare('PRAGMA user_version').get()!.user_version).toBe(9);
        for (const sql of queries) {
          const plan = index
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(
              ...(sql.includes('o.role=?')
                ? ['"/example/applying.ts"', '"definition"', 20, 0]
                : ['"/example/applying.ts"', 20, 0]),
            )
            .map((row) => String(row.detail));
          expect(plan.join('\n')).toContain('SEARCH r USING PRIMARY KEY (file_ordinal=?)');
          expect(plan.join('\n')).toContain('SEARCH o USING PRIMARY KEY (file_ordinal=? AND ref_ordinal=?');
          expect(plan.filter((detail) => /^SCAN /.test(detail))).toEqual([]);
        }
      } finally {
        index.close();
      }
    } finally {
      prepared.mockRestore();
      fixture.authority.close();
    }
  });
  describe('keyed lookups', () => {
    const byJson = (left: unknown, right: unknown) => JSON.stringify(left).localeCompare(JSON.stringify(right));
    function linkedSource() {
      const button = file('button');
      button.componentRefs = [{ componentId: 'button', name: 'Button', roles: ['definition'] }];
      const card = file('card');
      card.componentRefs = [
        { componentId: 'button', name: 'Button', roles: ['application', 'reference'] },
        { componentId: 'card', name: 'Card', roles: ['definition'] },
        { componentId: 'shadow', name: 'Button', roles: ['reference'] },
        { componentId: 'unused', name: 'Unused', roles: [] },
      ];
      const page = file('page', '');
      return capture(
        [button, card, page],
        [
          { fromFileId: 'card', specifier: './button', outcome: 'resolved', targetFileId: 'button' },
          { fromFileId: 'card', specifier: './gone', outcome: 'unresolved' },
          { fromFileId: 'page', specifier: './button', outcome: 'resolved', targetFileId: 'button' },
          { fromFileId: 'page', specifier: './card', outcome: 'resolved', targetFileId: 'card' },
          { fromFileId: 'page', specifier: 'react', outcome: 'external' },
          { fromFileId: 'page', specifier: './page', outcome: 'cycle', targetFileId: 'page' },
        ],
      );
    }
    function lookups(authority: ReturnType<typeof publish>['authority']) {
      const names = ['Button', 'Card', 'Unused', 'Missing'];
      const ids = ['button', 'card', 'page', 'missing'];
      return {
        symbols: names.map((name) =>
          authority
            .findSymbol(name, 0, 100)
            .entries.map((entry) => ({ componentId: entry.componentId, role: entry.role, fileId: entry.file.fileId }))
            .sort(byJson),
        ),
        importers: ids.map((id) => authority.importers(id, 0, 100).entries),
        owners: ['button', 'card', 'unused'].map((id) => ({
          definition: authority.ownerFile(id)?.fileId ?? null,
          files: authority.readOwner(id, 0, 100).entries.map((entry) => entry.fileId),
        })),
        pathOwners: ['/example/card.ts', '/example/page.ts'].map((path) => authority.pathOwners(path).entries),
        bounds: authority
          .pageFiles(0, 100)
          .entries.map((entry) => authority.fullFileBounds(entry))
          .map(({ lines, codeUnits }) => [lines, codeUnits]),
        imports: authority.importOutcomes(['resolved', 'external', 'excluded']),
      };
    }

    it('return the rows a scan of the captured files and edges gives', () => {
      const source = linkedSource();
      const fixture = publish(source);
      try {
        const scanned = {
          symbols: ['Button', 'Card', 'Unused', 'Missing'].map((name) =>
            source.files
              .flatMap((entry) =>
                entry.componentRefs
                  .filter((ref) => ref.name === name)
                  .flatMap((ref) =>
                    ref.roles.map((role) => ({ componentId: ref.componentId, role, fileId: entry.fileId })),
                  ),
              )
              .sort(byJson),
          ),
          importers: ['button', 'card', 'page', 'missing'].map((id) =>
            source.resolution.flatMap((edge, ordinal) =>
              edge.targetFileId === id
                ? [
                    {
                      ordinal,
                      recordId: expect.stringMatching(/^[a-f0-9]{64}$/),
                      outcome: edge.outcome,
                      fromFileId: edge.fromFileId,
                    },
                  ]
                : [],
            ),
          ),
          imports: source.resolution.flatMap((edge) =>
            ['resolved', 'external', 'excluded'].includes(edge.outcome)
              ? []
              : [
                  {
                    path: `/example/${edge.fromFileId}.ts`,
                    outcome: edge.outcome,
                    pointer: expect.stringMatching(/^[a-f0-9]{64}$/),
                  },
                ],
          ),
        };
        const found = lookups(fixture.authority);
        expect(found.symbols).toEqual(scanned.symbols);
        expect(found.symbols[0]).toHaveLength(4);
        expect(found.importers).toEqual(scanned.importers);
        expect(found.imports).toEqual(scanned.imports);
        expect(found.owners).toEqual([
          { definition: 'button', files: ['button', 'card'] },
          { definition: 'card', files: ['card'] },
          { definition: null, files: ['card'] },
        ]);
        expect(found.bounds).toEqual([
          [3, 21],
          [3, 21],
          [3, 21],
        ]);
        expect(fixture.authority.importers('button', 1, 1)).toMatchObject({
          entries: [{ ordinal: 2, fromFileId: 'page' }],
          total: 2,
          nextOffset: null,
        });
      } finally {
        fixture.authority.close();
      }
    });

    it('read through indexes without scanning a lookup table', () => {
      const fixture = publish(linkedSource());
      const prepared = vi.spyOn(DatabaseSync.prototype, 'prepare');
      let queries: string[];
      try {
        lookups(fixture.authority);
        queries = [
          ...new Set(
            prepared.mock.calls
              .map(([sql]) => sql)
              .filter((sql) => /owner_refs|owner_roles|FROM edges/.test(sql) && !sql.startsWith('CREATE')),
          ),
        ];
      } finally {
        prepared.mockRestore();
        fixture.authority.close();
      }
      expect(queries.length).toBeGreaterThanOrEqual(8);
      const index = new DatabaseSync(join(fixture.writer.directory, 'record-index.sqlite'), { readOnly: true });
      try {
        expect(index.prepare('PRAGMA user_version').get()!.user_version).toBe(9);
        const scans = queries.flatMap((sql) =>
          index
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all()
            .map((row) => String(row.detail))
            .filter((detail) => /^SCAN (?!json_each)/.test(detail))
            .map((detail) => `${detail} in ${sql}`),
        );
        expect(scans.filter((scan) => !scan.includes('e.outcome'))).toEqual([]);
      } finally {
        index.close();
      }
    });

    it('rebuilds a version 6 lookup on open and returns the same rows', () => {
      const fixture = publish(linkedSource());
      const expected = JSON.stringify(lookups(fixture.authority));
      fixture.authority.close();
      const path = join(fixture.writer.directory, 'record-index.sqlite');
      chmodSync(path, 0o600);
      const old = new DatabaseSync(path);
      old.exec(`DROP TABLE owner_roles;
        CREATE TABLE owners (owner TEXT, file_ordinal INTEGER, ref_ordinal INTEGER, role TEXT, name TEXT);
        CREATE TABLE input_file_bounds (record_id TEXT PRIMARY KEY, code_units INTEGER NOT NULL, lines INTEGER NOT NULL) WITHOUT ROWID;
        PRAGMA user_version=6;`);
      old.close();
      chmodSync(path, 0o400);
      const reopened = openCapturedSource(fixture.db, fixture.sessionId, fixture.descriptor.handle);
      if (reopened.readiness !== 'ready') throw new Error(reopened.reason);
      try {
        expect(JSON.stringify(lookups(reopened.authority))).toBe(expected);
      } finally {
        reopened.authority.close();
      }
      const check = new DatabaseSync(path, { readOnly: true });
      try {
        expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(9);
        expect(
          check
            .prepare("SELECT name FROM sqlite_master WHERE name IN ('owners','input_file_bounds','owner_roles')")
            .all()
            .map((row) => row.name),
        ).toEqual(['owner_roles']);
      } finally {
        check.close();
      }
    });

    it('rejects an owner reference that repeats a role', () => {
      const repeated = file('repeated');
      repeated.componentRefs = [{ componentId: 'card', name: 'Card', roles: ['reference', 'reference'] }];
      expect(() => publish(capture([repeated]))).toThrow('Invalid captured owner reference');
    });
  });

  it('finalizes reference lookups larger than the record index page cache', () => {
    const owner = file('one');
    const location = {
      fileId: owner.fileId,
      canonicalPath: owner.canonicalPath,
      textHash: owner.textHash,
      startLine: 1,
      endLine: 1,
      startOffset: 0,
      endOffset: 1,
      binding: 'verified' as const,
      padding: 'x'.repeat(300),
    };
    const identity = `${location.canonicalPath}:${location.textHash}:0:1`;
    const references = Array.from({ length: 20000 }, (_, ordinal) => ({
      id: `${identity}:value-${ordinal}`,
      kind: 'value',
      location,
      expression: 'example',
      owner: null,
      ancestors: [],
      conditions: [],
      targets: [],
      inputs: [],
      history: [],
      arguments: [],
      reasons: ['unresolved'],
    }));
    const index = {
      componentId: 'owner-a',
      schemaVersion: 1,
      semantics: 'lexical-reference-observations',
      componentDeclarationId: identity,
      declaration: location,
      files: [],
      references,
      summaries: [],
      omissions: [],
      coverage: 'partial',
      limits: { maxNodes: 100, maxReferences: 100000, maxDepth: 10 },
      used: { nodes: 1, references: references.length, files: 0, depth: 0 },
    };
    const source = capture([owner]),
      context = setup(),
      writer = beginCapturedSource(context.db, context);
    try {
      expect(
        finalizeCapturedSource(writer, {
          capture: writer.encode(source),
          observations: writer.encode({}),
          referenceIndexes: [index] as never,
          extractionByteBinding: source.extractionByteBinding,
        }).handle.readiness,
      ).toBe('ready');
    } finally {
      writer.abort();
    }
  });
  it('retains original provisional ordinals across second-pass replacements', () => {
    const context = setup(),
      writer = beginCapturedSource(context.db, context);
    writer.stageFile('first', { roles: [], text: { ref: 'a'.repeat(64) } });
    writer.stageFile('second', { roles: ['binding'] });
    writer.stageFile('first', { roles: ['definition'], text: { ref: 'a'.repeat(64) } });
    expect([...writer.stagedFiles()].map((entry) => [entry.key, entry.ordinal, entry.metadata.roles])).toEqual([
      ['first', 0, ['definition']],
      ['second', 1, ['binding']],
    ]);
    writer.abort();
  });
  it('preserves native exact serialization, optional fields, numeric keys, nulls and split surrogates', () => {
    const context = setup(),
      writer = beginCapturedSource(context.db, context);
    const text = 'x'.repeat(8191) + '😀\ud800\udc00\udfff';
    const value = {
      optional: undefined,
      '10': null,
      '2': -0,
      empty: [],
      nested: { text, number: Infinity, truth: true },
    };
    const source = capture([file('one')]);
    const encoded = writer.encode(value);
    const descriptor = writer.finalize({
      capture: writer.encode(source),
      observations: writer.encode({ rejected: [value] }),
      extractionByteBinding: 'unverified',
    });
    const codec = new ExactSourceCodec(writer.directory);
    try {
      expect(codec.digest(encoded)).toBe(hash(JSON.stringify(value)));
      expect(codec.materialize(encoded)).toEqual(JSON.parse(JSON.stringify(value)));
    } finally {
      codec.close();
      writer.abort();
    }
    expect(descriptor.handle.digest).toMatch(/^[a-f0-9]{64}$/);
  });
  it('supports incremental original text and arrays without a hydrated envelope', () => {
    const context = setup(),
      writer = beginCapturedSource(context.db, context);
    const text = 'x'.repeat(8191) + '😀' + 'z'.repeat(16000) + '\ud800';
    const textRoot = writer.text([text.slice(0, 8192), text.slice(8192, 16385), text.slice(16385)]);
    const captured = writer.object([
      { key: 'kind', value: 'full' },
      { key: 'text', value: textRoot },
    ]);
    const original = { ...file('one'), textHash: hash(text), captured: { kind: 'full' as const, text } };
    const fileRoot = writer.object(
      Object.entries(original).map(([key, value]) => ({
        key,
        value: key === 'captured' ? captured : writer.encode(value),
      })),
    );
    writer.append('files', fileRoot);
    const originalCapture = capture([original]);
    const captureRoot = writer.object(
      Object.entries(originalCapture).map(([key, value]) => ({
        key,
        value: key === 'files' ? writer.collection('files') : writer.encode(value),
      })),
    );
    const descriptor = writer.finalize({
      capture: captureRoot,
      observations: writer.encode({}),
      extractionByteBinding: 'unverified',
    });
    writer.publish(descriptor, (handle) =>
      updateStep(
        context.db,
        context.extractionStepId,
        'complete',
        {
          sourceEnvelopeId: handle.envelopeId,
          sourceEnvelopeDigest: handle.digest,
          sourceExtractionStepId: String(handle.extractionStepId),
        },
        undefined,
        { withinTransaction: true },
      ),
    );
    const opened = openCapturedSource(context.db, context.sessionId);
    if (opened.readiness !== 'ready') throw new Error(opened.reason);
    try {
      const saved = opened.authority.fileById('one')!;
      let offset: number | null = 0,
        recovered = '';
      while (offset !== null) {
        const page = opened.authority.readFileChunks(saved, offset, 2);
        recovered += page.entries.map((entry) => entry.text).join('');
        offset = page.nextOffset;
      }
      expect(recovered).toBe(text);
    } finally {
      opened.authority.close();
    }
  });
  it('matches selected outgoing/config closure and preserves unavailable and excerpt files', () => {
    const files = [
      file('one'),
      file('two', 'owner-b'),
      file('excerpt', '', 'excerpts'),
      file('missing', '', 'unavailable'),
      file('config', ''),
    ];
    files[0]!.compilerContextId = 'ctx';
    files[1]!.compilerContextId = 'other';
    const source = capture(files);
    source.resolution = [
      { fromFileId: 'one', specifier: './excerpt', outcome: 'resolved', targetFileId: 'excerpt' },
      { fromFileId: 'excerpt', specifier: './missing', outcome: 'resolved', targetFileId: 'missing' },
      { fromFileId: 'missing', specifier: './one', outcome: 'cycle', targetFileId: 'one' },
      { fromFileId: 'config', specifier: './two', outcome: 'resolved', targetFileId: 'two' },
    ];
    source.compilerContexts = [
      {
        contextId: 'ctx',
        configPath: null,
        status: 'fallback',
        referenceOutcome: 'fallback',
        configFiles: [{ fileId: 'config', textHash: files[4]!.textHash! }],
        compilerOptions: {},
        diagnostics: [],
      },
    ];
    const { digest: _digest, ...payload } = source;
    source.digest = hash(JSON.stringify(payload));
    const fixture = publish(source);
    try {
      expect(fixture.authority.readFileChunks(fixture.authority.fileById('missing')!).entries).toEqual([]);
      expect(fixture.authority.readFileChunks(fixture.authority.fileById('excerpt')!).entries[0]?.startLine).toBe(2);
    } finally {
      fixture.authority.close();
    }
  });
  it('reads inclusive line ranges in one pass with a code-unit budget', () => {
    const text = (id: string, content: string) => ({
      ...file(id, ''),
      textHash: hash(content),
      captured: { kind: 'full' as const, text: content },
    });
    const fixture = publish(
      capture([
        file('one'),
        file('excerpt', '', 'excerpts'),
        file('missing', '', 'unavailable'),
        text('crlf', 'a\r\nb\r\n'),
      ]),
    );
    try {
      const one = fixture.authority.fileById('one')!;
      expect(fixture.authority.readLines(one, 1, 99, 1000)).toEqual({
        ranges: [{ startLine: 1, endLine: 3, text: 'first\nsecond 😀\nlast\ud800' }],
        nextLine: null,
        nextColumn: null,
      });
      expect(fixture.authority.readLines(one, 2, 2, 1000).ranges).toEqual([
        { startLine: 2, endLine: 2, text: 'second 😀' },
      ]);
      expect(fixture.authority.readLines(one, 4, 9, 1000)).toEqual({ ranges: [], nextLine: null, nextColumn: null });
      expect(fixture.authority.readLines(one, 1, 3, 12)).toEqual({
        ranges: [{ startLine: 1, endLine: 1, text: 'first' }],
        nextLine: 2,
        nextColumn: null,
      });
      expect(fixture.authority.readLines(one, 2, 3, 3)).toEqual({
        ranges: [{ startLine: 2, endLine: 2, text: 'sec' }],
        nextLine: 2,
        nextColumn: 3,
      });
      expect(fixture.authority.readLines(one, 2, 3, 3, 3)).toEqual({
        ranges: [{ startLine: 2, endLine: 2, text: 'ond' }],
        nextLine: 2,
        nextColumn: 6,
      });
      expect(fixture.authority.readLines(one, 2, 3, 2, 6)).toEqual({
        ranges: [{ startLine: 2, endLine: 2, text: ' ' }],
        nextLine: 2,
        nextColumn: 7,
      });
      expect(fixture.authority.readLines(one, 2, 3, 3, 7)).toEqual({
        ranges: [{ startLine: 2, endLine: 2, text: '😀' }],
        nextLine: 3,
        nextColumn: null,
      });
      const crlf = fixture.authority.fileById('crlf')!;
      expect(fixture.authority.readLines(crlf, 1, 99, 1000).ranges).toEqual([
        { startLine: 1, endLine: 3, text: 'a\r\nb\r\n' },
      ]);
      expect(fixture.authority.readLines(crlf, 2, 2, 1000).ranges).toEqual([{ startLine: 2, endLine: 2, text: 'b\r' }]);
      expect(fixture.authority.fullFileBounds(crlf).lines).toBe(3);
      const excerpt = fixture.authority.fileById('excerpt')!;
      expect(fixture.authority.readLines(excerpt, 1, 3, 1000).ranges).toEqual([
        { startLine: 2, endLine: 2, text: 'second 😀' },
      ]);
      expect(fixture.authority.readLines(excerpt, 3, 3, 1000).ranges).toEqual([]);
      expect(fixture.authority.readLines(fixture.authority.fileById('missing')!, 1, 3, 1000).ranges).toEqual([]);
      expect(() => fixture.authority.readLines(one, 0, 3, 1000)).toThrow('Invalid captured line range');
      expect(() => fixture.authority.readLines(one, 3, 2, 1000)).toThrow('Invalid captured line range');
      expect(() => fixture.authority.readLines(one, 1, 2, 1000, -1)).toThrow('Invalid captured line column');
    } finally {
      fixture.authority.close();
    }
  });
  it('maps code-unit offsets of a full file to its lines', () => {
    const fixture = publish(capture([file('one'), file('excerpt', '', 'excerpts')]));
    try {
      const one = fixture.authority.fileById('one')!;
      expect(fixture.authority.lineRange(one, 0, 5)).toEqual({ startLine: 1, endLine: 1 });
      expect(fixture.authority.lineRange(one, 3, 8)).toEqual({ startLine: 1, endLine: 2 });
      expect(fixture.authority.lineRange(one, 16, 18)).toEqual({ startLine: 3, endLine: 3 });
      expect(fixture.authority.lineRange(fixture.authority.fileById('excerpt')!, 0, 1)).toBeUndefined();
    } finally {
      fixture.authority.close();
    }
  });
  it('returns the first file row of each file id in one read', () => {
    const fixture = publish(capture([file('one'), file('two', 'owner-b')]));
    try {
      const files = fixture.authority.filesById(['two', 'one', 'absent', 'two']);
      expect([...files.keys()].sort()).toEqual(['one', 'two']);
      expect(files.get('one')).toEqual(fixture.authority.fileById('one'));
      expect(fixture.authority.filesById([]).size).toBe(0);
    } finally {
      fixture.authority.close();
    }
  });
  it('preserves first alias/ordinal owner precedence and exact canonical UTF16 location binding', () => {
    const first = file('one');
    const alias = { ...file('alias'), canonicalPath: first.canonicalPath, displayPath: 'alias.ts' };
    const fixture = publish(capture([first, alias]));
    try {
      expect(fixture.authority.firstFileByPath(first.canonicalPath)?.fileId).toBe('one');
      expect(fixture.authority.ownerFile('owner-a')?.ordinal).toBe(0);
      const binder = createCapturedLocationBinder([first, alias]);
      for (const location of [
        {
          fileId: null,
          canonicalPath: first.canonicalPath,
          textHash: first.textHash,
          startLine: 2,
          endLine: 2,
          startOffset: 6,
          endOffset: 12,
          binding: 'unverified' as const,
        },
        {
          fileId: null,
          canonicalPath: first.canonicalPath,
          textHash: hash('changed'),
          startLine: 1,
          endLine: 1,
          startOffset: 0,
          endOffset: 1,
          binding: 'unverified' as const,
        },
        {
          fileId: null,
          canonicalPath: first.canonicalPath,
          textHash: first.textHash,
          startLine: 1,
          endLine: 2,
          startOffset: 0,
          endOffset: 500,
          binding: 'unverified' as const,
        },
      ])
        expect(fixture.authority.bindLocation(location)).toEqual(binder(location));
    } finally {
      fixture.authority.close();
    }
  });
  it('withholds readiness until atomic completion and rolls back callback failures', () => {
    const context = setup(),
      writer = beginCapturedSource(context.db, context),
      source = capture([file('one')]);
    const descriptor = writer.finalize({
      capture: writer.encode(source),
      observations: writer.encode({}),
      extractionByteBinding: 'unverified',
    });
    expect(openCapturedSource(context.db, context.sessionId).readiness).toBe('unavailable');
    expect(() =>
      writer.publish(descriptor, () => {
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(context.db.prepare('SELECT count(*) AS n FROM session_source_envelopes').get()!.n).toBe(0);
    expect(context.db.prepare('SELECT count(*) AS n FROM session_source_validation_receipts').get()!.n).toBe(0);
    expect(() => writer.publish(descriptor, () => {})).toThrow('complete exact extraction outputs');
    writer.abort();
    expect(existsSync(writer.directory)).toBe(false);
  });
  it('rolls back publication when the artifact changes during the completion callback', () => {
    const context = setup(),
      writer = beginCapturedSource(context.db, context),
      descriptor = writer.finalize({
        capture: writer.encode(capture([file('one'), file('two', 'owner-b')])),
        observations: writer.encode({}),
        extractionByteBinding: 'unverified',
      });
    try {
      expect(() =>
        writer.publish(descriptor, (handle) => {
          updateStep(
            context.db,
            context.extractionStepId,
            'complete',
            {
              sourceEnvelopeId: handle.envelopeId,
              sourceEnvelopeDigest: handle.digest,
              sourceExtractionStepId: String(handle.extractionStepId),
            },
            undefined,
            { withinTransaction: true },
          );
          const path = join(writer.directory, 'records.jsonl'),
            bytes = readFileSync(path),
            marker = bytes.indexOf(Buffer.from('owner-b'));
          chmodSync(path, 0o600);
          bytes[marker + 6] = 'c'.charCodeAt(0);
          writeFileSync(path, bytes);
        }),
      ).toThrow('physical identity');
      expect(context.db.prepare('SELECT count(*) AS n FROM session_source_envelopes').get()!.n).toBe(0);
      expect(context.db.prepare('SELECT count(*) AS n FROM session_captured_source_roots').get()!.n).toBe(0);
      expect(context.db.prepare('SELECT status FROM steps WHERE id=?').get(context.extractionStepId)!.status).toBe(
        'pending',
      );
    } finally {
      if (context.db.prepare('SELECT count(*) AS n FROM session_source_envelopes').get()!.n === 0) writer.abort();
    }
  });
  it('rejects stale expected handles, changed candidates and unrequested global record tamper on reopen', () => {
    const fixture = publish(capture([file('one'), file('two', 'owner-b')]));
    expect(
      openCapturedSource(fixture.db, fixture.sessionId, { ...fixture.descriptor.handle, digest: hash('stale') })
        .readiness,
    ).toBe('unavailable');
    const records = join(fixture.writer.directory, 'records.jsonl');
    fixture.authority.close();
    chmodSync(records, 0o600);
    const bytes = readFileSync(records);
    const position = bytes.indexOf(Buffer.from('bundle'));
    const marker = bytes.indexOf(Buffer.from('owner-b'));
    expect(marker).toBeGreaterThan(-1);
    bytes[marker + 6] = 'c'.charCodeAt(0);
    writeFileSync(records, bytes);
    expect(position).toBe(-1);
    const receipt = () => fixture.db.prepare('SELECT * FROM session_source_validation_receipts').all();
    const before = receipt();
    expect(openCapturedSource(fixture.db, fixture.sessionId).readiness).toBe('unavailable');
    expect(receipt()).toEqual(before);
  });
  it('closes and cancels without publishing partial artifacts or serving closed pages', async () => {
    const context = setup(),
      controller = new AbortController(),
      writer = beginCapturedSource(context.db, { ...context, signal: controller.signal });
    controller.abort();
    expect(() => writer.encode({ partial: true })).toThrow();
    writer.abort();
    writer.abort();
    expect(existsSync(writer.directory)).toBe(false);
    const fixture = publish(capture([file('one')]));
    await fixture.authority.drain();
    fixture.authority.close();
    expect(() => fixture.authority.pageFiles()).toThrow('closed');
  });
  it('refuses legacy envelope expansion and unsupported indivisible source units explicitly', () => {
    const context = setup();
    updateStep(context.db, context.extractionStepId, 'complete', {
      sourceEnvelopeId: 'legacy',
      sourceEnvelopeDigest: hash('legacy'),
      sourceExtractionStepId: String(context.extractionStepId),
    });
    context.db
      .prepare(
        `INSERT INTO session_source_envelopes(envelope_id,session_id,step_id,digest,payload_json,created_at)VALUES(?,?,?,?,?,?)`,
      )
      .run(
        'legacy',
        context.sessionId,
        context.extractionStepId,
        hash('legacy'),
        JSON.stringify({ capture: { text: 'x'.repeat(100000) } }),
        'now',
      );
    expect(openCapturedSource(context.db, context.sessionId)).toEqual({
      readiness: 'unavailable',
      reason: 'legacy-source-envelope-requires-admitted-expansion',
    });
    const next = setup(),
      writer = beginCapturedSource(next.db, next);
    expect(() => writer.encode({ text: 'x'.repeat(2 * 1024 * 1024) })).toThrow('incremental publication');
    writer.abort();
  });
  it('rejects logical/capture digest mismatch and invalid global reference/composition evidence before seal', () => {
    for (const observations of [
      { referenceIndexes: [{ schemaVersion: 1 }] },
      { rejected: [], composition: { claims: [], conflicts: {} } },
    ]) {
      const context = setup(),
        writer = beginCapturedSource(context.db, context),
        source = capture([file('one')]);
      expect(() =>
        writer.finalize({
          capture: writer.encode(source),
          observations: writer.encode(observations),
          extractionByteBinding: 'unverified',
        }),
      ).toThrow();
      expect(existsSync(writer.directory)).toBe(false);
    }
  });
});
