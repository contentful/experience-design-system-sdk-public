import { registerCapturedExplorationView } from './captured-view-binding.js';
import { observeGenerationMemoryBound } from '../memory/generation-memory-mode.js';
import { DatabaseSync } from 'node:sqlite';
import type { ExplorationSourceInput } from '@contentful/experience-design-system-types';
import type { CapturedExplorationViewBinding } from './captured-view-binding.js';
import {
  openCapturedSource,
  type CapturedSourceReader,
} from '../persistence/src/session/repositories/source-evidence-store/reader.js';
import {
  loadExtractionSourceDiagnostics,
  type ExtractionSourceDiagnosticsRead,
} from '../persistence/src/session/repositories/extraction-diagnostics-read.js';
import { SOURCE_UNIT_BYTES } from '../persistence/src/session/repositories/source-evidence-store/types.js';
import { borrowCapturedExplorationSource, CapturedProjectionCapacityError } from './managed-source-projections.js';
import { profileImportSync } from '../profiling/import-profile.js';

const capturedAuthorities = new WeakMap<
  object,
  {
    reader: CapturedSourceReader;
    binding: CapturedExplorationViewBinding;
    compilerDiagnostics: ExtractionSourceDiagnosticsRead;
  }
>();
export const capturedProjectionAuthority = (value: unknown) =>
  value && typeof value === 'object' ? capturedAuthorities.get(value) : undefined;

export function withCapturedProjectionReference<T>(
  binding: CapturedExplorationViewBinding,
  read: (source: ExplorationSourceInput) => T,
): T {
  const db = new DatabaseSync(binding.dbPath, { readOnly: true });
  try {
    db.exec('BEGIN');
    try {
      const opened = profileImportSync('inventory.artifacts.open-captured-source', () =>
        openCapturedSource(db, binding.sessionId, binding.handle),
      );
      if (opened.readiness !== 'ready') throw new Error(`Captured projection binding unavailable: ${opened.reason}`);
      try {
        const size = db
          .prepare(
            'SELECT length(CAST(payload_json AS BLOB)) AS bytes FROM extraction_source_diagnostics WHERE session_id=?',
          )
          .get(binding.sessionId);
        if (
          Number(size?.bytes ?? 0) > SOURCE_UNIT_BYTES &&
          !observeGenerationMemoryBound({
            bound: 'transport-bytes',
            scope: 'request',
            operation: 'indexed-evidence',
            observedBytes: Number(size?.bytes ?? 0),
            limitBytes: SOURCE_UNIT_BYTES,
          })
        )
          throw new CapturedProjectionCapacityError(SOURCE_UNIT_BYTES, 'metadata');
        const compilerDiagnostics = loadExtractionSourceDiagnostics(db, binding.sessionId, opened.authority);
        return opened.authority.withStableSnapshot(() => {
          const source = profileImportSync('inventory.artifacts.project-captured-source', () =>
            borrowCapturedExplorationSource(opened.authority, compilerDiagnostics),
          );
          const unregister = registerCapturedExplorationView(source, binding);
          capturedAuthorities.set(source, { reader: opened.authority, binding, compilerDiagnostics });
          try {
            return read(source);
          } finally {
            capturedAuthorities.delete(source);
            unregister();
          }
        });
      } finally {
        opened.authority.close();
      }
    } finally {
      db.exec('ROLLBACK');
    }
  } finally {
    db.close();
  }
}
