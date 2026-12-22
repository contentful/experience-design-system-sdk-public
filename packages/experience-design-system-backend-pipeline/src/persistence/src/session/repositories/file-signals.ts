import type { DatabaseSync } from 'node:sqlite';
import type { ExtractionDiagnostics } from '../../../../steps/extraction/src/candidates/types.js';
import type { SourceResolutionOutcome } from '../../../../steps/extraction/source-evidence/types.js';
import {
  canonicalSourceFactPath,
  vueFilePath,
} from '../../../../steps/extraction/src/candidates/bind-source-candidates.js';
import type { SealedCapturedSource } from './source-evidence-store/reader.js';
import { signalId } from './shared/signal-id.js';
import type { CapturedModuleOutcome } from './captured-modules.js';

type ModuleDiagnostic = ExtractionDiagnostics['modules'][number];

const IMPORT_CATEGORIES = {
  resolved: undefined,
  external: undefined,
  excluded: undefined,
  unresolved: 'import-unresolved',
  unreadable: 'import-unreadable',
  'budget-exhausted': 'import-budget-exhausted',
  cycle: 'import-cycle',
  unsupported: 'import-unsupported',
} as const satisfies Record<SourceResolutionOutcome, string | undefined>;

const MODULE_CATEGORIES = {
  resolved: undefined,
  external: undefined,
  unresolved: 'module-unresolved',
  unavailable: 'module-unavailable',
} as const satisfies Record<ModuleDiagnostic['outcome'], string | undefined>;

type DefinedValue<T> = Exclude<T[keyof T], undefined>;
type FileSignalCategory = DefinedValue<typeof IMPORT_CATEGORIES> | DefinedValue<typeof MODULE_CATEGORIES>;

export interface ImportOutcome {
  path: string;
  outcome: SourceResolutionOutcome;
  pointer: string;
}

export interface FileSignalRow {
  path: string;
  signalId: string;
  category: FileSignalCategory;
  pointer: string;
}

function categoryOf<T extends Record<string, string | undefined>>(categories: T, outcome: string): T[keyof T] {
  if (!Object.hasOwn(categories, outcome)) throw new Error(`Unknown source outcome: ${outcome}`);
  return categories[outcome as keyof T];
}

function row(category: FileSignalCategory, path: string, pointer: string): FileSignalRow {
  return { path, signalId: signalId(category, path, pointer), category, pointer };
}

export function fileSignalRows(
  imports: Iterable<ImportOutcome>,
  modules: Iterable<CapturedModuleOutcome>,
): FileSignalRow[] {
  const rows: FileSignalRow[] = [];
  for (const { path, outcome, pointer } of imports) {
    const category = categoryOf(IMPORT_CATEGORIES, outcome);
    if (category) rows.push(row(category, path, pointer));
  }
  for (const { module, pointer } of modules) {
    const category = categoryOf(MODULE_CATEGORIES, module.outcome);
    if (category) rows.push(row(category, canonicalSourceFactPath(vueFilePath(module.fromPath)), pointer));
  }
  return rows;
}

const SETTLED_IMPORTS = Object.keys(IMPORT_CATEGORIES).filter(
  (outcome) => !IMPORT_CATEGORIES[outcome as SourceResolutionOutcome],
);

export function capturedImportOutcomes(reader: SealedCapturedSource): ImportOutcome[] {
  return reader.importOutcomes(SETTLED_IMPORTS) as ImportOutcome[];
}

export function storeFileSignals(db: DatabaseSync, sessionId: string, rows: readonly FileSignalRow[]): void {
  db.prepare('DELETE FROM file_signals WHERE session_id = ?').run(sessionId);
  const insert = db.prepare(
    'INSERT OR IGNORE INTO file_signals (session_id, path, signal_id, category, pointer) VALUES (?, ?, ?, ?, ?)',
  );
  for (const { path, signalId, category, pointer } of rows) insert.run(sessionId, path, signalId, category, pointer);
}
