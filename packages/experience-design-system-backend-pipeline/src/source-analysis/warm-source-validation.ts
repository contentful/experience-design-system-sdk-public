import { DatabaseSync } from 'node:sqlite';
import { profileImportSync } from '../profiling/import-profile.js';
import type { SourceEvidenceHandle } from '../persistence/src/session/repositories/db.js';
import {
  CapturedSourceReader,
  upgradeCaptureHash,
} from '../persistence/src/session/repositories/source-evidence-store/reader.js';
import { initializeCapturedSourceStore } from '../persistence/src/session/repositories/source-evidence-store/schema.js';
import { readSourceValidationReceipt } from '../persistence/src/session/repositories/source-evidence-store/validation-receipt.js';
import type { CapturedSourceDescriptor } from '../persistence/src/session/repositories/source-evidence-store/types.js';

export function warmSourceValidation(input: {
  dbPath: string;
  sessionId: string;
  handle?: SourceEvidenceHandle;
  signal?: AbortSignal;
}): void {
  input.signal?.throwIfAborted();
  const probe = new DatabaseSync(input.dbPath, { readOnly: true });
  let descriptor: CapturedSourceDescriptor;
  try {
    if (!probe.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_captured_source_roots'").get())
      return;
    const row = probe
      .prepare(
        `SELECT CASE WHEN length(CAST(r.descriptor_json AS BLOB))<=65536 THEN r.descriptor_json END AS descriptor
      FROM session_captured_source_roots r JOIN session_source_envelopes e ON e.envelope_id=r.envelope_id
      JOIN steps s ON s.id=e.step_id
      WHERE e.session_id=? AND s.status='complete' AND r.current=1 AND s.command='analyze extract'
      AND e.step_id=COALESCE(?,(SELECT id FROM steps WHERE session_id=? AND command='analyze extract' ORDER BY id DESC LIMIT 1))`,
      )
      .get(input.sessionId, input.handle?.extractionStepId ?? null, input.sessionId);
    if (!row?.descriptor) return;
    descriptor = JSON.parse(String(row.descriptor));
    if (descriptor.format !== 'captured-source-records' || descriptor.version !== 1 || !descriptor.handle) return;
    if (
      input.handle &&
      (input.handle.envelopeId !== descriptor.handle.envelopeId ||
        ![descriptor.handle.digest, descriptor.handle.rootRecordId].includes(input.handle.digest))
    )
      return;
    if (readSourceValidationReceipt(probe, descriptor)) return;
  } finally {
    probe.close();
  }
  profileImportSync('source.validation.warm', () => {
    input.signal?.throwIfAborted();
    const db = new DatabaseSync(input.dbPath);
    try {
      db.exec(
        'PRAGMA busy_timeout=5000; PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE; BEGIN IMMEDIATE;',
      );
      try {
        initializeCapturedSourceStore(db);
        descriptor = upgradeCaptureHash(db, descriptor);
        if (!readSourceValidationReceipt(db, descriptor)) {
          const source = new CapturedSourceReader(db, descriptor, { signal: input.signal, persistValidation: true });
          try {
            source.assertCurrent();
          } finally {
            source.close();
          }
        }
        input.signal?.throwIfAborted();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      db.close();
    }
  });
}
