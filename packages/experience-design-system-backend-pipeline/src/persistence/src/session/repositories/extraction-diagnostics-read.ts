import type { DatabaseSync } from 'node:sqlite';
import type { ExtractionDiagnostics } from '../../../../steps/extraction/src/candidates/types.js';
import { isExtractionDiagnosticsPayload } from './source-evidence-validation.js';

export type ExtractionSourceDiagnosticsRead =
  | { status: 'available'; diagnostics: ExtractionDiagnostics }
  | { status: 'absent' | 'corrupt' | 'unsupported' };

export function loadExtractionSourceDiagnostics(db: DatabaseSync, sessionId: string): ExtractionSourceDiagnosticsRead {
  const row = db
    .prepare('SELECT payload_json FROM extraction_source_diagnostics WHERE session_id = ?')
    .get(sessionId) as { payload_json: string } | undefined;
  if (!row) return { status: 'absent' };
  try {
    const diagnostics = JSON.parse(row.payload_json) as unknown;
    if (
      diagnostics !== null &&
      typeof diagnostics === 'object' &&
      'schemaVersion' in diagnostics &&
      diagnostics.schemaVersion !== 1
    ) {
      return { status: 'unsupported' };
    }
    if (!isExtractionDiagnosticsPayload(diagnostics)) return { status: 'corrupt' };
    return { status: 'available', diagnostics };
  } catch {
    return { status: 'corrupt' };
  }
}
