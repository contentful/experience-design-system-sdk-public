import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ExtractionDiagnostics } from '../../../../steps/extraction/src/candidates/types.js';
import type { SourceResolutionOutcome } from '../../../../steps/extraction/source-evidence/types.js';
import {
  canonicalSourceFactPath,
  vueFilePath,
} from '../../../../steps/extraction/src/candidates/bind-source-candidates.js';
import type { CapturedSourceReader } from './source-evidence-store/reader.js';
import { recordId } from './source-evidence-store/exact-codec.js';
import { requiredField } from './source-evidence-store/source-lookup.js';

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
  const signalId = createHash('sha256')
    .update(JSON.stringify([category, path, pointer]))
    .digest('hex');
  return { path, signalId, category, pointer };
}

export function fileSignalRows(
  imports: Iterable<ImportOutcome>,
  modules: readonly ModuleDiagnostic[],
): FileSignalRow[] {
  const rows: FileSignalRow[] = [];
  for (const { path, outcome, pointer } of imports) {
    const category = categoryOf(IMPORT_CATEGORIES, outcome);
    if (category) rows.push(row(category, path, pointer));
  }
  for (const { fromPath, specifier, outcome } of modules) {
    const category = categoryOf(MODULE_CATEGORIES, outcome);
    if (category)
      rows.push(row(category, canonicalSourceFactPath(vueFilePath(fromPath)), JSON.stringify([fromPath, specifier])));
  }
  return rows;
}

export function capturedImportOutcomes(reader: CapturedSourceReader): ImportOutcome[] {
  const { codec, capture } = reader;
  const text = (value: Parameters<typeof codec.field>[0], key: string): string =>
    String(codec.materialize(requiredField(codec, value, key)));
  const unsettled = new Map<string, Array<{ outcome: SourceResolutionOutcome; pointer: string }>>();
  for (const entry of codec.entries(requiredField(codec, capture, 'resolution'))) {
    const outcome = text(entry.value, 'outcome') as SourceResolutionOutcome;
    if (!categoryOf(IMPORT_CATEGORIES, outcome)) continue;
    const from = text(entry.value, 'fromFileId');
    unsettled.set(from, [...(unsettled.get(from) ?? []), { outcome, pointer: recordId(entry.value) }]);
  }
  if (unsettled.size === 0) return [];
  const outcomes: ImportOutcome[] = [];
  for (const entry of codec.entries(requiredField(codec, capture, 'files'))) {
    const fileId = text(entry.value, 'fileId');
    const edges = unsettled.get(fileId);
    if (!edges) continue;
    unsettled.delete(fileId);
    const path = text(entry.value, 'canonicalPath');
    for (const edge of edges) outcomes.push({ path, ...edge });
  }
  if (unsettled.size > 0) throw new Error('Captured resolution names a file outside the capture');
  return outcomes;
}

export function storeFileSignals(db: DatabaseSync, sessionId: string, rows: readonly FileSignalRow[]): void {
  db.prepare('DELETE FROM file_signals WHERE session_id = ?').run(sessionId);
  const insert = db.prepare(
    'INSERT OR IGNORE INTO file_signals (session_id, path, signal_id, category, pointer) VALUES (?, ?, ?, ?, ?)',
  );
  for (const { path, signalId, category, pointer } of rows) insert.run(sessionId, path, signalId, category, pointer);
}
