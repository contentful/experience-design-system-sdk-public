import type { DatabaseSync } from 'node:sqlite';
import type { ExtractionDiagnostics } from '../../../../steps/extraction/src/candidates/types.js';
import { isExtractionDiagnosticsPayload } from './source-evidence-validation.js';
import { capturedModuleOutcomes } from './captured-modules.js';
import type { SealedCapturedSource } from './source-evidence-store/reader.js';

export type ExtractionSourceDiagnosticsRead =
  | { status: 'available'; diagnostics: ExtractionDiagnostics }
  | { status: 'absent' | 'corrupt' | 'unsupported' };

export function loadExtractionSourceDiagnostics(
  db: DatabaseSync,
  sessionId: string,
  source: SealedCapturedSource,
): ExtractionSourceDiagnosticsRead {
  const row = db
    .prepare('SELECT payload_json FROM extraction_source_diagnostics WHERE session_id = ?')
    .get(sessionId) as { payload_json: string } | undefined;
  if (!row) return { status: 'absent' };
  const modules = capturedModuleOutcomes(source).map(({ module }) => module);
  try {
    const stored = JSON.parse(row.payload_json) as unknown;
    if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return { status: 'corrupt' };
    if ('schemaVersion' in stored && stored.schemaVersion !== 1) return { status: 'unsupported' };
    const diagnostics = { ...stored, modules };
    if (!isExtractionDiagnosticsPayload(diagnostics)) return { status: 'corrupt' };
    return { status: 'available', diagnostics };
  } catch {
    return { status: 'corrupt' };
  }
}
