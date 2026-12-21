import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureSourceEvidence } from '../../src/steps/extraction/source-evidence/capture.js';
import { encodeCapturedSource } from '../../src/steps/extraction/source-evidence/captured-source-producer/index.js';
import {
  beginCapturedSource,
  openCapturedSource,
} from '../../src/persistence/src/session/repositories/source-evidence-store/index.js';

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function setup(command: Parameters<typeof session.createStep>[2] = 'analyze extract') {
  const db = session.openPipelineDb(':memory:');
  databases.push(db);
  const { sessionId } = session.getOrCreateSession(db, 'new', undefined, { command });
  const stepId = session.createStep(db, sessionId, command, {});
  const component: RawComponentDefinition = {
    name: 'Surface',
    source: 'Surface.tsx',
    framework: 'react',
    props: [{ name: 'label', type: 'string', required: false }],
    slots: [],
  };
  session.storeRawComponents(db, sessionId, [component]);
  const input = {
    sessionId,
    stepId,
    components: [{ ...component, description: 'updated' }],
    cycles: [{ path: ['Surface', 'Surface'], edges: [] }],
    scannedFiles: ['Surface.tsx'],
    outputs: {
      sessionId,
      sourceEnvelopeId: 'source-example',
      sourceEnvelopeDigest: 'digest-example',
      sourceExtractionStepId: String(stepId),
    },
  };
  return { db, input };
}

function snapshot(db: DatabaseSync) {
  return Object.fromEntries(
    ['raw_components', 'raw_props', 'slot_cycles', 'scanned_files', 'steps'].map((table) => [
      table,
      db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ]),
  );
}

describe('transaction-neutral extraction completion', () => {
  it.each([false, true])('joins the managed publication transaction (completion failure: %s)', async (fail) => {
    const { db, input } = setup();
    const directory = mkdtempSync(join(tmpdir(), 'extraction-completion-write-'));
    const sourcePath = join(directory, 'Surface.tsx');
    writeFileSync(sourcePath, 'export const Surface = () => null;');
    const capture = await captureSourceEvidence({ projectRoot: directory, filePaths: [sourcePath] });
    const writer = beginCapturedSource(db, {
      sessionId: input.sessionId,
      extractionStepId: input.stepId,
      storageDirectory: directory,
    });
    try {
      const descriptor = encodeCapturedSource(writer, { capture, observations: { accepted: [], rejected: [] } });
      const before = snapshot(db);
      if (fail)
        db.exec(
          "CREATE TRIGGER fail_complete BEFORE UPDATE OF status ON steps WHEN NEW.status='complete' BEGIN SELECT RAISE(ABORT,'completion failed'); END",
        );
      const publish = () =>
        writer.publish(descriptor, (handle) =>
          session.writePreparedExtractionCompletion(db, {
            ...input,
            outputs: {
              sourceEnvelopeId: handle.envelopeId,
              sourceEnvelopeDigest: handle.digest,
              sourceExtractionStepId: String(handle.extractionStepId),
            },
          }),
        );
      if (fail) {
        expect(publish).toThrow('completion failed');
        expect(db.isTransaction).toBe(false);
        expect(snapshot(db)).toEqual(before);
        expect(db.prepare('SELECT COUNT(*) AS count FROM session_source_envelopes').get()?.count).toBe(0);
        expect(db.prepare('SELECT COUNT(*) AS count FROM session_captured_source_roots').get()?.count).toBe(0);
        expect(openCapturedSource(db, input.sessionId, undefined, { storageDirectory: directory }).readiness).toBe(
          'unavailable',
        );
        writer.abort();
      } else {
        const handle = publish();
        expect(db.isTransaction).toBe(false);
        expect(db.prepare('SELECT COUNT(*) AS count FROM session_source_envelopes').get()?.count).toBe(1);
        const source = openCapturedSource(db, input.sessionId, handle, { storageDirectory: directory });
        expect(source.readiness).toBe('ready');
        if (source.readiness !== 'ready') throw new Error(source.reason);
        try {
          expect(source.authority.pageFiles().total).toBe(1);
        } finally {
          source.authority.close();
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('clears extraction signal rows when no captured source is published', () => {
    const { db, input } = setup();
    db.prepare(`INSERT INTO components (session_id, component_id) VALUES (?, 'remote:stale')`).run(input.sessionId);
    db.prepare(
      `INSERT INTO component_signals (session_id, component_id, signal_id, category, reason, certainty, pointer)
       VALUES (?, 'remote:stale', 'stale', 'rejected-call', 'unknown-component', 'unknown', 'stale')`,
    ).run(input.sessionId);
    db.exec('BEGIN');
    session.writePreparedExtractionCompletion(db, input);
    db.exec('COMMIT');
    expect(db.prepare('SELECT count(*) AS n FROM component_signals').get()!.n).toBe(0);
  });

  it('exposes the pending-step and prepared-write contracts', () => {
    expect(session.assertPendingExtractionStep).toBeTypeOf('function');
    expect(session.writePreparedExtractionCompletion).toBeTypeOf('function');
  });

  it('admits only the exact pending extraction owner', () => {
    const { db, input } = setup();
    expect(() => session.assertPendingExtractionStep(db, input)).not.toThrow();
    expect(() => session.assertPendingExtractionStep(db, { ...input, sessionId: 'other-session' })).toThrow(
      'Extraction step',
    );
    expect(() => session.assertPendingExtractionStep(db, { ...input, stepId: -1 })).toThrow('Extraction step');
    session.updateStep(db, input.stepId, 'failed', {}, 'example');
    expect(() => session.assertPendingExtractionStep(db, input)).toThrow('Extraction step');
  });

  it('rejects another command without mutating its rows', () => {
    const { db, input } = setup('analyze select');
    const before = snapshot(db);
    db.exec('BEGIN');
    expect(() => session.writePreparedExtractionCompletion(db, input)).toThrow('Extraction step');
    expect(db.isTransaction).toBe(true);
    db.exec('ROLLBACK');
    expect(snapshot(db)).toEqual(before);
  });

  it('refuses autocommit before touching rows or source publication', () => {
    const { db, input } = setup();
    const before = snapshot(db);
    let published = false;
    expect(() =>
      session.writePreparedExtractionCompletion(db, input, () => {
        published = true;
      }),
    ).toThrow('active transaction');
    expect(published).toBe(false);
    expect(snapshot(db)).toEqual(before);
  });

  it('writes rows and scans before source publication and completes only afterward', () => {
    const { db, input } = setup();
    db.exec('BEGIN');
    session.writePreparedExtractionCompletion(db, input, () => {
      expect(db.isTransaction).toBe(true);
      expect(db.prepare('SELECT status FROM steps WHERE id=?').get(input.stepId)?.status).toBe('pending');
      expect(db.prepare('SELECT path FROM scanned_files').all()).toEqual([{ path: 'Surface.tsx' }]);
      expect(db.prepare('SELECT path_json FROM slot_cycles').get()?.path_json).toBe(
        JSON.stringify(['Surface', 'Surface']),
      );
    });
    expect(db.isTransaction).toBe(true);
    expect(db.prepare('SELECT status, outputs FROM steps WHERE id=?').get(input.stepId)).toEqual({
      status: 'complete',
      outputs: JSON.stringify(input.outputs),
    });
    db.exec('COMMIT');
  });

  it('leaves rollback ownership with the caller when source publication fails', () => {
    const { db, input } = setup();
    const before = snapshot(db);
    db.exec('BEGIN');
    expect(() =>
      session.writePreparedExtractionCompletion(db, input, () => {
        throw new Error('publication failed');
      }),
    ).toThrow('publication failed');
    expect(db.isTransaction).toBe(true);
    expect(db.prepare('SELECT status FROM steps WHERE id=?').get(input.stepId)?.status).toBe('pending');
    db.exec('ROLLBACK');
    expect(snapshot(db)).toEqual(before);
  });

  it('leaves all writes rollbackable if the completed step write fails', () => {
    const { db, input } = setup();
    const before = snapshot(db);
    db.exec(
      "CREATE TRIGGER fail_complete BEFORE UPDATE OF status ON steps WHEN NEW.status='complete' BEGIN SELECT RAISE(ABORT,'completion failed'); END",
    );
    db.exec('BEGIN');
    expect(() => session.writePreparedExtractionCompletion(db, input)).toThrow('completion failed');
    expect(db.isTransaction).toBe(true);
    db.exec('ROLLBACK');
    expect(snapshot(db)).toEqual(before);
  });
});
