import { profileImportSync } from '../../../../profiling/import-profile.js';
import { assertCapturedSourceReadable } from './managed-raw-source-read.js';
import { RawComponentReadAdmission, type RawComponentReadOptions } from './raw-component-read-admission.js';
export type { RawComponentReadOptions } from './raw-component-read-admission.js';
import { clearHoldSignal, holdComponent, prepareReviewSignalWrite, readHeldDraft } from './held-components.js';
import { agentCallId } from '../../../../agents/services/run-agent-call.js';
import type { StoredPropCandidates } from './representation-candidates.js';
import { modelLabel, type RepresentationPlan } from '@contentful/experience-design-system-types';
import { COMPONENTS_TABLE_SQL, deleteComponents, prepareComponentInsert } from './components.js';
import { REMOTE_ENTITIES_TABLES_SQL } from './remote-entities.js';
import { AGENT_CALLS_TABLE_SQL } from './agent-calls.js';
import { AGENT_READS_TABLE_SQL } from './agent-reads.js';
import { attachGeneratedModels, loadModelInputs, MODEL_SELECTIONS_TABLE_SQL } from './model-selections.js';
import { applySqlitePragmas } from './shared/sqlite-pragmas.js';
import { PROP_FORWARDS_TABLE_SQL, writePropForwards, type PropForward } from './prop-forwards.js';
import { REMOTE_BINDINGS_TABLE_SQL, boundComponentId, exportKeySql } from './remote-bindings.js';
import { withTransaction } from './shared/with-transaction.js';
import { DatabaseSync } from 'node:sqlite';
import { classificationDefaultIntent } from '@contentful/experience-design-system-types';
import { mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { getPipelineDbPath } from '../helpers/pipeline-db-path.js';
export { getPipelineDbPath } from '../helpers/pipeline-db-path.js';
import { dirname, resolve } from 'node:path';
import { escapeForRegExp, excerptAroundNames } from '../helpers/source-excerpt.js';
import type {
  RawComponentDefinition,
  RawPropDefinition,
  RawSlotDefinition,
} from '../../../../steps/extraction/src/types/component.js';
import type { SourceCapture } from '../../../../steps/extraction/source-evidence/types.js';
import type { CDFComponentEntry } from '../../../../steps/shared/index.js';
import type { ToolCall, ComponentSourceRef } from '../../../../agents/index.js';
import type { ComponentTypeSummary } from '../../../../steps/shared/index.js';
import type { SlotCycle, SlotEdge } from '../../../../steps/composition/src/types/graph.js';
import { deriveComponentId } from '../helpers/components/derive-component-id.js';
import { mapContentfulTypeToCdfType, resolveCdfCategory } from '../helpers/cdf/cdf-mappers.js';
import { parseCdfStructure, serializeCdfStructure } from '../helpers/cdf/cdf-structure.js';
import { indexRowsByKey } from '../helpers/shared/index-rows-by-key.js';
import { getLatestCompletedSessionForCommand, type MatchHints as SessionMatchHints } from './sessions/read.js';
import { updateSessionTimestamp } from './sessions/write.js';
import { getSessionIdForStep } from './steps/read.js';
import { createPendingStep, updatePendingStepsToInterrupted, updateStepStatus } from './steps/write.js';
import { getOrCreateSessionForCommand, type SessionResolution } from '../services/session-resolver.js';
import { getRawTokenNamePaths } from './tokens/read.js';
import { initializeCapturedSourceStore } from './source-evidence-store/schema.js';
import type { SealedCapturedSource } from './source-evidence-store/reader.js';
import {
  componentSignalsTableSql,
  type CapturedSignalStatus,
  deleteReferenceSignals,
  prepareReferenceSignalWrite,
  replaceComponentSignals,
  storeCapturedComponentSignals,
} from './component-signals.js';
import {
  COMPONENT_LINKS_TABLE_SQL,
  SLOT_CHILD_NAMES_SQL,
  SLOT_LINKS_SQL,
  componentReferences,
  deleteSlotLinks,
  prepareSlotLinkWrite,
  replaceModelLinks,
  sessionComponentReferences,
  type ComponentReferences,
  type LinkDecider,
} from './component-links.js';
import { capturedImportOutcomes, fileSignalRows, storeFileSignals } from './file-signals.js';
import {
  SOURCE_TYPE_GRAPH_TABLES_SQL,
  replaceSourceTypeGraphs,
  type PreparedSourceTypeGraphs,
  type SourceTypeGraphFiles,
} from './source-type-graphs.js';
import { loadOmissionProof, storedOmissionProof } from '../../../../steps/extraction/src/types/omission-proof.js';
import { capturedModuleOutcomes } from './captured-modules.js';

// Tokens — repositories/tokens/{read,write}.ts and services/tokens/*
export {
  getDtcgTokensForSession as loadDTCGTokens,
  getRawTokenNamePaths as loadRawTokenNamePaths,
  getRawTokenNamePathRows as loadRawTokenNamePathRows,
} from './tokens/read.js';
export { storeDtcgTokens as storeDTCGTokens } from '../services/tokens/store-dtcg-tokens.js';
export { applyTokenToolCalls } from '../services/tokens/apply-tool-calls.js';
export { replaceRawTokenNamePaths } from '../services/tokens/replace-raw-token-name-paths.js';
export { replaceRawPropTokenPaths } from '../services/tokens/replace-raw-prop-token-paths.js';

export type CommandName =
  | 'analyze extract'
  | 'analyze select'
  | 'generate components'
  | 'generate tokens'
  | 'apply'
  | 'print components'
  | 'print tokens'
  | 'map tokens'
  | 'fetch existing entities'
  | 'import';

const rawComponentsTableSql = (table: string): string => `
CREATE TABLE IF NOT EXISTS ${table} (
  session_id                       TEXT NOT NULL,
  component_id                     TEXT NOT NULL,
  name                             TEXT NOT NULL,
  source                           TEXT NOT NULL,
  framework                        TEXT NOT NULL,
  extracted_at                     TEXT NOT NULL,
  status                           TEXT NOT NULL DEFAULT 'extracted',
  cdf_schema                       TEXT,
  description                      TEXT,
  extraction_confidence            INTEGER,
  needs_review                     INTEGER NOT NULL DEFAULT 0,
  reject_reason                    TEXT,
  component_description_rationale  TEXT,
  props_rationale                  TEXT,
  slots_rationale                  TEXT,
  name_qualifier                   TEXT,
  PRIMARY KEY (session_id, component_id),
  FOREIGN KEY (session_id, component_id) REFERENCES components(session_id, component_id) ON DELETE CASCADE
);
`;

const RAW_COMPONENTS_COLUMNS =
  'session_id, component_id, name, source, framework, extracted_at, status, cdf_schema, description, extraction_confidence, needs_review, reject_reason, component_description_rationale, props_rationale, slots_rationale, name_qualifier';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS migrations (
  name        TEXT NOT NULL PRIMARY KEY,
  applied_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT NOT NULL PRIMARY KEY,
  name        TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS steps (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  command       TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  started_at    TEXT NOT NULL,
  completed_at  TEXT,
  inputs        TEXT NOT NULL DEFAULT '{}',
  outputs       TEXT NOT NULL DEFAULT '{}',
  error         TEXT,
  updated_at    TEXT NOT NULL
);

${COMPONENTS_TABLE_SQL}
${AGENT_CALLS_TABLE_SQL}
${AGENT_READS_TABLE_SQL}
${rawComponentsTableSql('raw_components')}
${componentSignalsTableSql('component_signals')}
CREATE TABLE IF NOT EXISTS file_signals (
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path        TEXT NOT NULL,
  signal_id   TEXT NOT NULL,
  category    TEXT NOT NULL CHECK (category IN ('import-unresolved', 'import-unreadable', 'import-budget-exhausted',
    'import-cycle', 'import-unsupported', 'module-unresolved', 'module-unavailable')),
  pointer     TEXT NOT NULL,
  PRIMARY KEY (session_id, path, signal_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS raw_props (
  session_id        TEXT NOT NULL,
  component_id      TEXT NOT NULL,
  name              TEXT NOT NULL,
  type              TEXT NOT NULL,
  required          INTEGER NOT NULL CHECK (required IN (0, 1)),
  category          TEXT CHECK (category IN ('content', 'design', 'state')),
  default_value     TEXT,
  description       TEXT,
  token_reference   TEXT,
  position          INTEGER NOT NULL,
  cdf_type          TEXT,
  cdf_category      TEXT CHECK (cdf_category IN ('content', 'design', 'state')),
  cdf_token_kind    TEXT,
  rationale         TEXT,
  source_start_line INTEGER,
  source_end_line   INTEGER,
  PRIMARY KEY (session_id, component_id, name),
  FOREIGN KEY (session_id, component_id) REFERENCES raw_components(session_id, component_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS raw_prop_allowed_values (
  session_id   TEXT NOT NULL,
  component_id TEXT NOT NULL,
  prop_name    TEXT NOT NULL,
  position     INTEGER NOT NULL,
  value        TEXT NOT NULL,
  PRIMARY KEY (session_id, component_id, prop_name, position),
  FOREIGN KEY (session_id, component_id, prop_name) REFERENCES raw_props(session_id, component_id, name) ON DELETE CASCADE
);
${PROP_FORWARDS_TABLE_SQL}
CREATE TABLE IF NOT EXISTS raw_slots (
  session_id   TEXT NOT NULL,
  component_id TEXT NOT NULL,
  name         TEXT NOT NULL,
  is_default   INTEGER NOT NULL CHECK (is_default IN (0, 1)),
  description  TEXT,
  position     INTEGER NOT NULL,
  required     INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0, 1)),
  PRIMARY KEY (session_id, component_id, name),
  FOREIGN KEY (session_id, component_id) REFERENCES raw_components(session_id, component_id) ON DELETE CASCADE
);

${COMPONENT_LINKS_TABLE_SQL}
${MODEL_SELECTIONS_TABLE_SQL}
${REMOTE_ENTITIES_TABLES_SQL}
${REMOTE_BINDINGS_TABLE_SQL}
${SOURCE_TYPE_GRAPH_TABLES_SQL}
CREATE TABLE IF NOT EXISTS raw_token_groups (
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path         TEXT NOT NULL,
  description  TEXT,
  PRIMARY KEY (session_id, path)
);

CREATE TABLE IF NOT EXISTS raw_tokens (
  session_id   TEXT NOT NULL,
  path         TEXT NOT NULL,
  type         TEXT NOT NULL,
  value        TEXT NOT NULL,
  description  TEXT,
  PRIMARY KEY (session_id, path),
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS slot_cycles (
  session_id             TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  cycle_index            INTEGER NOT NULL,
  path_json              TEXT NOT NULL,
  edges_json             TEXT NOT NULL,
  suggested_break_json   TEXT,
  PRIMARY KEY (session_id, cycle_index)
);

CREATE TABLE IF NOT EXISTS session_source_envelopes (
  envelope_id  TEXT NOT NULL PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  step_id      INTEGER NOT NULL REFERENCES steps(id) ON DELETE CASCADE,
  digest       TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  UNIQUE (session_id, step_id)
);

CREATE TRIGGER IF NOT EXISTS session_source_envelopes_immutable
BEFORE UPDATE ON session_source_envelopes
BEGIN
  SELECT RAISE(ABORT, 'source envelopes are immutable');
END;

CREATE TABLE IF NOT EXISTS raw_prop_token_paths (
  session_id   TEXT NOT NULL,
  component_id TEXT NOT NULL,
  prop_name    TEXT NOT NULL,
  -- Who set this list. 'agent' is a map-tokens suggestion, which a later
  -- run of that step may freely revise. 'review' is a person's decision
  -- in the review editor, which a re-run must not overwrite.
  source       TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('agent', 'review')),
  position     INTEGER NOT NULL,
  path         TEXT NOT NULL,
  PRIMARY KEY (session_id, component_id, prop_name, position),
  FOREIGN KEY (session_id, component_id, prop_name)
    REFERENCES raw_props(session_id, component_id, name) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS raw_token_name_paths (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  raw_name   TEXT NOT NULL,
  path       TEXT NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('automatic', 'manual')),
  PRIMARY KEY (session_id, raw_name)
);

CREATE INDEX IF NOT EXISTS idx_steps_command          ON steps(session_id, command);
CREATE INDEX IF NOT EXISTS idx_raw_components_session ON raw_components(session_id);
`;

export function openPipelineDb(dbPath?: string): DatabaseSync {
  const path = dbPath ?? getPipelineDbPath();
  mkdirSync(dirname(path), { recursive: true });
  try {
    const db = new DatabaseSync(path);
    applySqlitePragmas(db);
    db.exec(SCHEMA);
    initializeCapturedSourceStore(db);
    applyDbMigrations(db);
    return db;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('database is locked')) {
      throw new Error('database is locked: another CLI process may be running. Retry once it exits.');
    }
    throw e;
  }
}

function moveReviewStateToSignals(db: DatabaseSync, columns: ReadonlySet<string>): void {
  if (!columns.has('review_reasons')) return;
  withTransaction(db, () => {
    db.exec(
      'INSERT OR IGNORE INTO components (session_id, component_id) SELECT session_id, component_id FROM raw_components',
    );
    const writeReviewSignal = prepareReviewSignalWrite(db);
    const rows = db
      .prepare("SELECT session_id, component_id, review_reasons FROM raw_components WHERE review_reasons <> '[]'")
      .all() as Array<{ session_id: string; component_id: string; review_reasons: string }>;
    for (const row of rows)
      for (const reason of parseReviewReasons(row.review_reasons))
        writeReviewSignal(row.session_id, row.component_id, reason);
    db.exec('ALTER TABLE raw_components DROP COLUMN review_reasons');
    holdLegacyReviewDrafts(db);
  });
}

function holdLegacyReviewDrafts(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT c.session_id, c.component_id, c.cdf_schema,
         (SELECT MAX(a.attempt) FROM agent_calls a
          WHERE a.session_id = c.session_id AND a.agent = 'components' AND a.subject_id = c.component_id) AS attempt
       FROM raw_components c WHERE c.cdf_schema IS NOT NULL`,
    )
    .all() as Array<{ session_id: string; component_id: string; cdf_schema: string; attempt: number | null }>;
  for (const row of rows) {
    const legacy = legacyReviewDraft(row.cdf_schema);
    if (legacy)
      holdComponent(db, row.session_id, row.component_id, {
        draft: legacy.entry,
        reason: legacy.error,
        callId: row.attempt === null ? null : agentCallId('components', row.component_id, row.attempt),
      });
  }
}

function legacyReviewDraft(serialized: string): { entry: CDFComponentEntry; error: string } | undefined {
  try {
    const { entry, error } = JSON.parse(serialized) as { entry?: CDFComponentEntry; error?: unknown };
    return entry && typeof error === 'string' ? { entry, error } : undefined;
  } catch {
    return undefined;
  }
}

function applyDbMigrations(db: DatabaseSync): void {
  const agentCallCols = db.prepare('PRAGMA table_info(agent_calls)').all() as Array<{ name: string }>;
  if (!agentCallCols.some((c) => c.name === 'reused')) {
    db.exec('ALTER TABLE agent_calls ADD COLUMN reused INTEGER NOT NULL DEFAULT 0 CHECK (reused IN (0, 1))');
  }

  const cols = db.prepare('PRAGMA table_info(raw_slots)').all() as Array<{
    name: string;
  }>;
  if (!cols.some((c) => c.name === 'required')) {
    db.exec('ALTER TABLE raw_slots ADD COLUMN required INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0, 1))');
  }

  const rawCompCols = db.prepare('PRAGMA table_info(raw_components)').all() as Array<{ name: string }>;
  const rawCompColNames = new Set(rawCompCols.map((c) => c.name));
  if (!rawCompColNames.has('extraction_confidence')) {
    db.exec('ALTER TABLE raw_components ADD COLUMN extraction_confidence INTEGER');
  }
  if (!rawCompColNames.has('needs_review')) {
    db.exec('ALTER TABLE raw_components ADD COLUMN needs_review INTEGER NOT NULL DEFAULT 0');
  }

  const rawPropCols = db.prepare('PRAGMA table_info(raw_props)').all() as Array<{ name: string }>;
  const rawPropColNames = new Set(rawPropCols.map((c) => c.name));
  if (!rawPropColNames.has('rationale')) {
    db.exec('ALTER TABLE raw_props ADD COLUMN rationale TEXT');
  }
  if (!rawPropColNames.has('source_start_line')) {
    db.exec('ALTER TABLE raw_props ADD COLUMN source_start_line INTEGER');
  }
  if (!rawPropColNames.has('source_end_line')) {
    db.exec('ALTER TABLE raw_props ADD COLUMN source_end_line INTEGER');
  }

  const rawPropsDdl = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'raw_props'`).get() as
    | { sql: string }
    | undefined;
  if (rawPropsDdl && !rawPropsDdl.sql.includes(`'unattached'`)) {
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.exec('BEGIN');
      try {
        db.exec(`
        CREATE TABLE raw_props__new (
          session_id        TEXT NOT NULL,
          component_id      TEXT NOT NULL,
          name              TEXT NOT NULL,
          type              TEXT NOT NULL,
          required          INTEGER NOT NULL CHECK (required IN (0, 1)),
          category          TEXT CHECK (category IN ('content', 'design', 'state')),
          default_value     TEXT,
          description       TEXT,
          token_reference   TEXT,
          position          INTEGER NOT NULL,
          cdf_type          TEXT,
          cdf_category      TEXT CHECK (cdf_category IN ('content', 'design', 'state', 'unattached')),
          cdf_token_kind    TEXT,
          rationale         TEXT,
          source_start_line INTEGER,
          source_end_line   INTEGER,
          PRIMARY KEY (session_id, component_id, name),
          FOREIGN KEY (session_id, component_id) REFERENCES raw_components(session_id, component_id) ON DELETE CASCADE
        );

        INSERT INTO raw_props__new
          (session_id, component_id, name, type, required, category, default_value,
           description, token_reference, position, cdf_type, cdf_category, cdf_token_kind,
           rationale, source_start_line, source_end_line)
        SELECT
          session_id, component_id, name, type, required, category, default_value,
          description, token_reference, position, cdf_type, cdf_category, cdf_token_kind,
          rationale, source_start_line, source_end_line
        FROM raw_props;

        DROP TABLE raw_props;
        ALTER TABLE raw_props__new RENAME TO raw_props;

        UPDATE raw_props
        SET cdf_category = 'unattached',
            cdf_type = CASE WHEN type = 'boolean' THEN 'boolean' ELSE 'string' END,
            required = 0
        WHERE cdf_type = 'excluded';
      `);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
  const rebuiltPropCols = db.prepare('PRAGMA table_info(raw_props)').all() as Array<{ name: string }>;
  if (!rebuiltPropCols.some((c) => c.name === 'cdf_structure')) {
    db.exec('ALTER TABLE raw_props ADD COLUMN cdf_structure TEXT');
  }
  if (!rebuiltPropCols.some((c) => c.name === 'source_shape')) {
    db.exec('ALTER TABLE raw_props ADD COLUMN source_shape TEXT');
  }
  if (!rebuiltPropCols.some((c) => c.name === 'omission_proof_json')) {
    db.exec('ALTER TABLE raw_props ADD COLUMN omission_proof_json TEXT');
  }
  for (const [column, type] of [
    ['source_root_id', 'TEXT'],
    ['source_required', 'INTEGER'],
    ['source_file_id', 'TEXT'],
    ['source_start_offset', 'INTEGER'],
    ['source_end_offset', 'INTEGER'],
    ['source_location_json', 'TEXT'],
    ['source_reuses_json', 'TEXT'],
    ['representation_candidates_json', 'TEXT'],
    ['source_defaults_json', 'TEXT'],
  ])
    if (!rebuiltPropCols.some((c) => c.name === column)) db.exec(`ALTER TABLE raw_props ADD COLUMN ${column} ${type}`);

  const tokenPathCols = db.prepare('PRAGMA table_info(raw_prop_token_paths)').all() as Array<{ name: string }>;
  if (tokenPathCols.length > 0 && !tokenPathCols.some((c) => c.name === 'source')) {
    // Pre-existing rows predate the review editor writing its own lists, so they
    // can only have come from map tokens — the 'agent' default is correct for them.
    db.exec(
      "ALTER TABLE raw_prop_token_paths ADD COLUMN source TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('agent', 'review'))",
    );
  }

  if (!rawCompColNames.has('reject_reason')) {
    db.exec('ALTER TABLE raw_components ADD COLUMN reject_reason TEXT');
  }

  if (!rawCompColNames.has('component_description_rationale')) {
    db.exec('ALTER TABLE raw_components ADD COLUMN component_description_rationale TEXT');
  }
  if (!rawCompColNames.has('props_rationale')) {
    db.exec('ALTER TABLE raw_components ADD COLUMN props_rationale TEXT');
  }
  if (!rawCompColNames.has('slots_rationale')) {
    db.exec('ALTER TABLE raw_components ADD COLUMN slots_rationale TEXT');
  }
  if (!rawCompColNames.has('name_qualifier')) {
    db.exec('ALTER TABLE raw_components ADD COLUMN name_qualifier TEXT');
  }
  moveReviewStateToSignals(db, rawCompColNames);
  const rawComponentsDdl = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'raw_components'`)
    .get() as { sql: string };
  if (!rawComponentsDdl.sql.includes('REFERENCES components')) {
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      withTransaction(db, () =>
        db.exec(`
          INSERT OR IGNORE INTO components (session_id, component_id)
            SELECT session_id, component_id FROM raw_components;
          ${rawComponentsTableSql('raw_components__new')}
          INSERT INTO raw_components__new (${RAW_COMPONENTS_COLUMNS})
            SELECT ${RAW_COMPONENTS_COLUMNS} FROM raw_components;
          DROP TABLE raw_components;
          ALTER TABLE raw_components__new RENAME TO raw_components;
          CREATE INDEX IF NOT EXISTS idx_raw_components_session ON raw_components(session_id);
        `),
      );
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
  const rawSlotColsForRationale = db.prepare('PRAGMA table_info(raw_slots)').all() as Array<{ name: string }>;
  if (!rawSlotColsForRationale.some((c) => c.name === 'rationale')) {
    db.exec('ALTER TABLE raw_slots ADD COLUMN rationale TEXT');
  }

  const signalsDdl = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'component_signals'`)
    .get() as { sql: string };
  if (!signalsDdl.sql.includes('slot_name')) {
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      withTransaction(db, () =>
        db.exec(`
          ${componentSignalsTableSql('component_signals__new')}
          INSERT INTO component_signals__new
            (session_id, component_id, signal_id, category, reason, certainty, subject_id, subject_name, pointer, resolved_by,
             slot_name)
            SELECT s.session_id, s.component_id, s.signal_id, s.category, s.reason, s.certainty, s.subject_id,
                   s.subject_name, CASE WHEN s.category = 'reference' THEN NULL ELSE s.pointer END, s.resolved_by,
                   CASE WHEN s.category = 'reference' THEN s.pointer END
            FROM component_signals s
            WHERE EXISTS (SELECT 1 FROM components c WHERE c.session_id = s.session_id AND c.component_id = s.component_id);
          DROP TABLE component_signals;
          ALTER TABLE component_signals__new RENAME TO component_signals;
        `),
      );
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }

  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'raw_slot_allowed_components'").get()) {
    withTransaction(db, () => {
      db.exec(`
        INSERT OR IGNORE INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by)
          SELECT a.session_id, a.component_id, 'slot', a.slot_name, c.component_id, 'host'
          FROM raw_slot_allowed_components a
          JOIN raw_components c ON c.session_id = a.session_id AND c.name = a.allowed_component;
        INSERT OR IGNORE INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by)
          SELECT a.session_id, a.component_id, 'slot', a.slot_name, r.component_id, 'host'
          FROM raw_slot_allowed_components a
          JOIN components r ON r.session_id = a.session_id AND r.component_id = 'remote:' || a.allowed_component
          WHERE NOT EXISTS (SELECT 1 FROM raw_components c WHERE c.session_id = a.session_id AND c.name = a.allowed_component);
      `);
      const writeReferenceSignal = prepareReferenceSignalWrite(db);
      const unmatched = db
        .prepare(
          `SELECT a.session_id, a.component_id, a.slot_name, a.allowed_component
           FROM raw_slot_allowed_components a
           WHERE NOT EXISTS (SELECT 1 FROM raw_components c WHERE c.session_id = a.session_id AND c.name = a.allowed_component)
             AND NOT EXISTS (
               SELECT 1 FROM components r WHERE r.session_id = a.session_id AND r.component_id = 'remote:' || a.allowed_component)`,
        )
        .all() as Array<{ session_id: string; component_id: string; slot_name: string; allowed_component: string }>;
      for (const row of unmatched)
        writeReferenceSignal(row.session_id, row.component_id, row.slot_name, row.allowed_component);
      db.exec('DROP TABLE raw_slot_allowed_components');
    });
  }

  db.exec(`
    DROP TABLE IF EXISTS extract_cache;
    DROP TABLE IF EXISTS select_cache;
    DROP TABLE IF EXISTS generation_cache;
    DROP TABLE IF EXISTS composition_cache;
    DROP TABLE IF EXISTS selection_cache;
    DROP TABLE IF EXISTS raw_component_source_evidence;
    DROP TABLE IF EXISTS extraction_source_diagnostics;
    DROP TABLE IF EXISTS scanned_files;
    DROP INDEX IF EXISTS idx_steps_session;
    DROP INDEX IF EXISTS idx_raw_props_session;
    DROP INDEX IF EXISTS idx_raw_slots_session;
    DROP INDEX IF EXISTS idx_raw_tokens_session;
    DROP INDEX IF EXISTS idx_raw_token_groups_session;
  `);
}

export interface ApplyToolCallsResult {
  classified: number;
  excluded: number;
  slots: number;
  warnings: string[];
}

export interface ApplyToolCallsOptions {
  componentReferences?: ComponentReferences;
  modelPlans?: ReadonlyMap<string, RepresentationPlan>;
  beforeCommit?: () => void;
  dryRun?: boolean;
}

export interface ComponentReviewMetadata {
  sourcePath: string | null;
  componentSource: string | null;
  props: Record<
    string,
    {
      rationale: string | null;
      sourceStartLine: number | null;
      sourceEndLine: number | null;
    }
  >;
}

export function loadComponentReviewMetadata(
  db: DatabaseSync,
  sessionId: string,
  componentId: string,
): ComponentReviewMetadata | null {
  const compRow = db
    .prepare(`SELECT component_id, source FROM raw_components WHERE session_id = ? AND component_id = ?`)
    .get(sessionId, componentId) as { component_id: string; source: string } | undefined;
  if (!compRow) return null;

  const propRows = db
    .prepare(
      `SELECT name, rationale, source_start_line, source_end_line FROM raw_props WHERE session_id = ? AND component_id = ?`,
    )
    .all(sessionId, compRow.component_id) as Array<{
    name: string;
    rationale: string | null;
    source_start_line: number | null;
    source_end_line: number | null;
  }>;

  const props: ComponentReviewMetadata['props'] = {};
  for (const r of propRows) {
    props[r.name] = {
      rationale: r.rationale,
      sourceStartLine: r.source_start_line,
      sourceEndLine: r.source_end_line,
    };
  }

  let componentSource: string;
  try {
    componentSource = readFileSync(compRow.source, 'utf8');
  } catch {
    componentSource = compRow.source;
  }

  return {
    sourcePath: compRow.source || null,
    componentSource,
    props,
  };
}

export interface ComponentRationale {
  name: string;
  description: string | null;
  descriptionRationale: string | null;
  propsRationale: string | null;
  slotsRationale: string | null;
  props: Array<{
    name: string;
    category: string | null;
    description: string | null;
    rationale: string | null;
  }>;
  slots: Array<{
    name: string;
    description: string | null;
    rationale: string | null;
  }>;
}

export function loadComponentRationale(
  db: DatabaseSync,
  sessionId: string,
  componentId: string,
): ComponentRationale | null {
  const compRow = db
    .prepare(
      `SELECT component_id, name, description, component_description_rationale, props_rationale, slots_rationale
       FROM raw_components WHERE session_id = ? AND component_id = ?`,
    )
    .get(sessionId, componentId) as
    | {
        component_id: string;
        name: string;
        description: string | null;
        component_description_rationale: string | null;
        props_rationale: string | null;
        slots_rationale: string | null;
      }
    | undefined;
  if (!compRow) return null;

  const propRows = db
    .prepare(
      `SELECT name, cdf_category, category, description, rationale FROM raw_props
       WHERE session_id = ? AND component_id = ? ORDER BY position`,
    )
    .all(sessionId, compRow.component_id) as Array<{
    name: string;
    cdf_category: string | null;
    category: string | null;
    description: string | null;
    rationale: string | null;
  }>;

  const slotRows = db
    .prepare(
      `SELECT name, description, rationale FROM raw_slots
       WHERE session_id = ? AND component_id = ? ORDER BY position`,
    )
    .all(sessionId, compRow.component_id) as Array<{
    name: string;
    description: string | null;
    rationale: string | null;
  }>;

  return {
    name: compRow.name,
    description: compRow.description,
    descriptionRationale: compRow.component_description_rationale,
    propsRationale: compRow.props_rationale,
    slotsRationale: compRow.slots_rationale,
    props: propRows.map((p) => ({
      name: p.name,
      category: p.cdf_category ?? p.category ?? null,
      description: p.description,
      rationale: p.rationale,
    })),
    slots: slotRows.map((s) => ({
      name: s.name,
      description: s.description,
      rationale: s.rationale,
    })),
  };
}

export function applyToolCalls(
  db: DatabaseSync,
  sessionId: string,
  componentId: string,
  componentName: string,
  calls: ToolCall[],
  incomingWarnings: string[],
  options: ApplyToolCallsOptions = {},
): ApplyToolCallsResult {
  const now = new Date().toISOString();
  const warnings = [...incomingWarnings];
  let classified = 0;
  let excluded = 0;
  let slots = 0;

  const updateProp = db.prepare(
    `UPDATE raw_props SET cdf_type = ?, cdf_category = ?, cdf_token_kind = ?, cdf_structure = ?, required = ?, description = ?, rationale = ?
     WHERE session_id = ? AND component_id = ? AND name = ?`,
  );
  const clearProp = db.prepare(CLEAR_PROP_SQL);
  const deleteAllowedValues = db.prepare(
    `DELETE FROM raw_prop_allowed_values WHERE session_id = ? AND component_id = ? AND prop_name = ?`,
  );
  const deleteTokenPaths = db.prepare(
    `DELETE FROM raw_prop_token_paths WHERE session_id = ? AND component_id = ? AND prop_name = ?`,
  );
  const insertAllowedValue = db.prepare(
    `INSERT OR IGNORE INTO raw_prop_allowed_values (session_id, component_id, prop_name, value, position)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const writeSlotLink = prepareSlotLinkWrite(db);
  const updateSlot = db.prepare(
    `UPDATE raw_slots SET required = ?, description = ? WHERE session_id = ? AND component_id = ? AND name = ?`,
  );

  db.exec('BEGIN');
  try {
    const references = options.componentReferences ?? sessionComponentReferences(db, sessionId);
    const selectedModels: RepresentationPlan[] = [];
    for (const call of calls) {
      if (call.tool === 'classify_component') {
        if (call.description !== undefined) {
          db.prepare('UPDATE raw_components SET description = ? WHERE session_id = ? AND component_id = ?').run(
            call.description,
            sessionId,
            componentId,
          );
        }
        if (call.rationale) {
          if (call.rationale.description !== undefined) {
            db.prepare(
              'UPDATE raw_components SET component_description_rationale = ? WHERE session_id = ? AND component_id = ?',
            ).run(call.rationale.description, sessionId, componentId);
          }
          if (call.rationale.props !== undefined) {
            db.prepare('UPDATE raw_components SET props_rationale = ? WHERE session_id = ? AND component_id = ?').run(
              call.rationale.props,
              sessionId,
              componentId,
            );
          }
          if (call.rationale.slots !== undefined) {
            db.prepare('UPDATE raw_components SET slots_rationale = ? WHERE session_id = ? AND component_id = ?').run(
              call.rationale.slots,
              sessionId,
              componentId,
            );
          }
        }
      } else if (call.tool === 'classify_prop') {
        const changes = updateProp.run(
          call.cdf_type ?? null,
          call.cdf_category,
          call.token_kind ?? null,
          serializeCdfStructure({ $items: call.items, $fields: call.fields }),
          call.required !== undefined ? (call.required ? 1 : 0) : 0,
          call.description ?? null,
          call.reason ?? null,
          sessionId,
          componentId,
          call.prop,
        ) as { changes: number };
        if (changes.changes === 0) {
          warnings.push(`${componentName}: classify_prop '${call.prop}' — prop not found, skipped`);
          continue;
        }
        if (call.representation_selection) {
          const plan = options.modelPlans?.get(call.prop);
          if (!plan) throw new Error(`${componentName}: no model plan for '${call.prop}'`);
          selectedModels.push(plan);
          deleteAllowedValues.run(sessionId, componentId, call.prop);
          deleteTokenPaths.run(sessionId, componentId, call.prop);
        } else if (call.cdf_type === 'token') {
          // A token property's options list is design token paths, written by
          // map tokens. An enum vocabulary is not part of that definition,
          // whether it is left over from a prior classification or supplied on
          // this very call against the tool contract — so it is dropped either
          // way, and the caller is told when it was asked for explicitly.
          deleteAllowedValues.run(sessionId, componentId, call.prop);
          if (call.values && call.values.length > 0) {
            const count = call.values.length;
            warnings.push(
              `${componentName}: classify_prop '${call.prop}' — dropped ${count} value${count === 1 ? '' : 's'} on a token property; its options list is $token.allowed, not $values`,
            );
          }
        } else {
          deleteTokenPaths.run(sessionId, componentId, call.prop);
          if (call.values === null || call.values?.length) deleteAllowedValues.run(sessionId, componentId, call.prop);
          call.values?.forEach((v, i) => insertAllowedValue.run(sessionId, componentId, call.prop, String(v), i));
        }
        const defaultIntent = classificationDefaultIntent(call);
        if (defaultIntent.action !== 'absent') {
          const storedDefault =
            defaultIntent.action === 'clear'
              ? CLEARED_DEFAULT
              : typeof defaultIntent.value === 'string'
                ? defaultIntent.value
                : JSON.stringify(defaultIntent.value);
          db.prepare(
            `UPDATE raw_props SET default_value = ? WHERE session_id = ? AND component_id = ? AND name = ?`,
          ).run(storedDefault, sessionId, componentId, call.prop);
        }
        classified++;
      } else if (call.tool === 'exclude_prop') {
        clearProp.run(call.reason || null, sessionId, componentId, call.prop);
        excluded++;
      } else if (call.tool === 'classify_slot') {
        const slotRequired = call.required !== undefined ? (call.required ? 1 : 0) : 1;
        const slotChanges = updateSlot.run(
          slotRequired,
          call.description ?? null,
          sessionId,
          componentId,
          call.slot,
        ) as { changes: number };
        if (slotChanges.changes === 0) {
          warnings.push(`${componentName}: classify_slot '${call.slot}' — slot not found, skipped`);
          continue;
        }
        if (call.rationale !== undefined) {
          db.prepare('UPDATE raw_slots SET rationale = ? WHERE session_id = ? AND component_id = ? AND name = ?').run(
            call.rationale,
            sessionId,
            componentId,
            call.slot,
          );
        }
        if (call.allowed_components !== undefined) {
          deleteSlotLinks(db, sessionId, componentId, call.slot);
          deleteReferenceSignals(db, sessionId, componentId, call.slot);
          for (const allowedComponent of new Set(call.allowed_components)) {
            const childIds = references.get(allowedComponent);
            if (childIds)
              for (const childId of childIds) writeSlotLink(sessionId, componentId, call.slot, childId, 'generate');
            else
              warnings.push(
                `${componentName}: classify_slot '${call.slot}' — dropped unknown allowed component '${allowedComponent}'`,
              );
          }
        }
        slots++;
      }
    }

    replaceModelLinks(db, sessionId, componentId, selectedModels);
    db.prepare(
      `UPDATE raw_components SET status = 'generated', cdf_schema = NULL, extracted_at = ? WHERE session_id = ? AND component_id = ?`,
    ).run(now, sessionId, componentId);
    clearHoldSignal(db, sessionId, componentId);
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    options.beforeCommit?.();
    db.exec(options.dryRun ? 'ROLLBACK' : 'COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  return { classified, excluded, slots, warnings };
}

export type MatchHints = SessionMatchHints;
export type { SessionResolution };

export function getOrCreateSession(
  db: DatabaseSync,
  sessionFlag: string | undefined,
  sessionName: string | undefined,
  hints: MatchHints,
): SessionResolution {
  return getOrCreateSessionForCommand(db, sessionFlag, sessionName, hints);
}

export function createStep(
  db: DatabaseSync,
  sessionId: string,
  command: CommandName,
  inputs: Record<string, string>,
): number {
  const now = new Date().toISOString();

  db.exec('BEGIN');
  try {
    updatePendingStepsToInterrupted(db, sessionId, command, now);
    const stepId = createPendingStep(db, sessionId, command, inputs, now);
    updateSessionTimestamp(db, sessionId, now);
    db.exec('COMMIT');
    return stepId;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function updateStep(
  db: DatabaseSync,
  stepId: number,
  status: 'complete' | 'failed',
  outputs: Record<string, string>,
  error?: string,
  options?: { withinTransaction?: boolean },
): void {
  const now = new Date().toISOString();
  const ownsTransaction = !options?.withinTransaction;
  if (ownsTransaction) db.exec('BEGIN');
  try {
    const stepSessionId = getSessionIdForStep(db, stepId);
    updateStepStatus(db, stepId, status, outputs, error ?? null, now);
    if (stepSessionId) {
      updateSessionTimestamp(db, stepSessionId, now);
    }
    if (ownsTransaction) db.exec('COMMIT');
  } catch (e) {
    if (ownsTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

export function storeRawComponents(
  db: DatabaseSync,
  sessionId: string,
  components: RawComponentDefinition[],
  options?: {
    status?: string;
    preserveCDF?: boolean;
    preserveStatus?: boolean;
    withinTransaction?: boolean;
    sourceTypeGraphs?: PreparedSourceTypeGraphs;
    representationCandidates?: ReadonlyMap<string, ReadonlyMap<string, StoredPropCandidates>>;
    propForwards?: readonly PropForward[];
  },
): void {
  const now = new Date().toISOString();

  const insertComp = db.prepare(
    `INSERT INTO raw_components (session_id, component_id, name, source, framework, extracted_at, extraction_confidence, needs_review)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertIdentity = prepareComponentInsert(db);
  const writeReviewSignal = prepareReviewSignalWrite(db);
  const insertProp = db.prepare(
    `INSERT INTO raw_props
       (session_id, component_id, name, type, required, category, default_value, description, token_reference, position, source_start_line, source_end_line, source_shape, omission_proof_json, source_root_id, source_required, source_file_id, source_start_offset, source_end_offset, source_location_json, source_reuses_json, representation_candidates_json, source_defaults_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertAllowedValue = db.prepare(
    `INSERT INTO raw_prop_allowed_values (session_id, component_id, prop_name, position, value)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const insertSlot = db.prepare(
    `INSERT INTO raw_slots (session_id, component_id, name, is_default, description, position)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const writeSlotLink = prepareSlotLinkWrite(db);
  const writeReferenceSignal = prepareReferenceSignalWrite(db);

  const ownsTransaction = !options?.withinTransaction;
  if (ownsTransaction) db.exec('BEGIN');
  try {
    type CDFSnapshot = {
      component_id: string;
      name: string;
      position: number;
      cdf_type: string;
      cdf_category: string;
      cdf_token_kind: string | null;
      cdf_structure: string | null;
    };
    type DescSnapshot = { component_id: string; description: string };
    type AVSnapshot = {
      component_id: string;
      prop_name: string;
      position: number;
      value: string;
    };
    type StatusSnapshot = {
      component_id: string;
      status: string;
      reject_reason: string | null;
    };

    let cdfSnapshot: CDFSnapshot[] = [];
    let descSnapshot: DescSnapshot[] = [];
    let avSnapshot: AVSnapshot[] = [];
    let statusSnapshot: StatusSnapshot[] = [];

    if (options?.preserveCDF) {
      cdfSnapshot = db
        .prepare(
          `SELECT component_id, name, position, cdf_type, cdf_category, cdf_token_kind, cdf_structure
           FROM raw_props WHERE session_id = ? AND cdf_type IS NOT NULL`,
        )
        .all(sessionId) as CDFSnapshot[];

      descSnapshot = db
        .prepare(
          `SELECT component_id, description
           FROM raw_components WHERE session_id = ? AND description IS NOT NULL`,
        )
        .all(sessionId) as DescSnapshot[];

      if (cdfSnapshot.length > 0) {
        avSnapshot = db
          .prepare(
            `SELECT component_id, prop_name, position, value
             FROM raw_prop_allowed_values WHERE session_id = ?`,
          )
          .all(sessionId) as AVSnapshot[];
      }
    }

    if (options?.preserveStatus) {
      statusSnapshot = db
        .prepare(
          `SELECT component_id, status, reject_reason
           FROM raw_components WHERE session_id = ?`,
        )
        .all(sessionId) as StatusSnapshot[];
    }

    deleteComponents(db, sessionId, 'local');
    profileImportSync('raw-components.store.type-graphs', () =>
      replaceSourceTypeGraphs(db, sessionId, options?.sourceTypeGraphs),
    );

    const componentIds = components.map((comp) => deriveComponentId(comp.name, comp.source));
    for (const [index, comp] of components.entries()) {
      const componentId = componentIds[index]!;
      insertIdentity(sessionId, componentId);
      insertComp.run(
        sessionId,
        componentId,
        comp.name,
        comp.source,
        comp.framework,
        now,
        comp.extractionConfidence ?? null,
        comp.needsReview ? 1 : 0,
      );
      for (const reason of comp.reviewReasons ?? []) writeReviewSignal(sessionId, componentId, reason);

      const sourceGraphs = options?.sourceTypeGraphs?.props.get(componentId);
      const candidates = options?.representationCandidates?.get(componentId);
      for (let i = 0; i < comp.props.length; i++) {
        const prop = comp.props[i]!;
        const sourceGraph = sourceGraphs?.get(prop.name);
        insertProp.run(
          sessionId,
          componentId,
          prop.name,
          prop.type,
          prop.required ? 1 : 0,
          prop.category ?? null,
          prop.defaultValue ?? null,
          prop.description ?? null,
          prop.tokenReference ?? null,
          i,
          prop.sourceStartLine ?? null,
          prop.sourceEndLine ?? null,
          prop.sourceShape ? JSON.stringify(prop.sourceShape) : null,
          storedOmissionProof(prop.omissionProof),
          sourceGraph?.rootId ?? null,
          sourceGraph ? (sourceGraph.required ? 1 : 0) : null,
          sourceGraph?.fileId ?? null,
          sourceGraph?.startOffset ?? null,
          sourceGraph?.endOffset ?? null,
          sourceGraph?.locationJson ?? null,
          sourceGraph?.reusesJson ?? null,
          candidates?.get(prop.name)?.candidates ?? null,
          candidates?.get(prop.name)?.defaults ?? null,
        );
        if (prop.allowedValues) {
          prop.allowedValues.forEach((v, j) => insertAllowedValue.run(sessionId, componentId, prop.name, j, v));
        }
      }

      for (let i = 0; i < comp.slots.length; i++) {
        const slot = comp.slots[i]!;
        insertSlot.run(sessionId, componentId, slot.name, slot.isDefault ? 1 : 0, slot.description ?? null, i);
      }
    }

    profileImportSync('raw-components.store.prop-forwards', () =>
      writePropForwards(db, sessionId, options?.propForwards ?? []),
    );

    const references = componentReferences(components.map((comp, index) => [comp.name, componentIds[index]!]));
    for (const [index, comp] of components.entries())
      for (const slot of comp.slots)
        for (const name of slot.allowedComponents ?? []) {
          const childIds = references.get(name);
          if (!childIds) writeReferenceSignal(sessionId, componentIds[index]!, slot.name, name);
          else
            for (const childId of childIds) writeSlotLink(sessionId, componentIds[index]!, slot.name, childId, 'host');
        }

    if (options?.preserveCDF && cdfSnapshot.length > 0) {
      const updateCDFByName = db.prepare(
        `UPDATE raw_props SET cdf_type = ?, cdf_category = ?, cdf_token_kind = ?, cdf_structure = ?
         WHERE session_id = ? AND component_id = ? AND name = ?`,
      );
      const updateCDFByPosition = db.prepare(
        `UPDATE raw_props SET cdf_type = ?, cdf_category = ?, cdf_token_kind = ?, cdf_structure = ?
         WHERE session_id = ? AND component_id = ? AND position = ? AND cdf_type IS NULL`,
      );
      const restoredPropKeys = new Set<string>();
      const unmatchedSnaps: CDFSnapshot[] = [];
      for (const snap of cdfSnapshot) {
        const result = updateCDFByName.run(
          snap.cdf_type,
          snap.cdf_category,
          snap.cdf_token_kind,
          snap.cdf_structure,
          sessionId,
          snap.component_id,
          snap.name,
        );
        if (Number(result.changes) > 0) {
          restoredPropKeys.add(`${snap.component_id}::${snap.name}`);
        } else {
          unmatchedSnaps.push(snap);
        }
      }
      for (const snap of unmatchedSnaps) {
        const result = updateCDFByPosition.run(
          snap.cdf_type,
          snap.cdf_category,
          snap.cdf_token_kind,
          snap.cdf_structure,
          sessionId,
          snap.component_id,
          snap.position,
        );
        if (Number(result.changes) > 0) {
          const matched = db
            .prepare(`SELECT name FROM raw_props WHERE session_id = ? AND component_id = ? AND position = ?`)
            .get(sessionId, snap.component_id, snap.position) as { name: string } | undefined;
          if (matched) {
            restoredPropKeys.add(`${snap.component_id}::${matched.name}`);
          }
        }
      }

      const updateDesc = db.prepare(
        `UPDATE raw_components SET description = ? WHERE session_id = ? AND component_id = ?`,
      );
      for (const snap of descSnapshot) {
        updateDesc.run(snap.description, sessionId, snap.component_id);
      }

      const relevantAV = avSnapshot.filter((av) => restoredPropKeys.has(`${av.component_id}::${av.prop_name}`));
      if (relevantAV.length > 0) {
        const deleteAV = db.prepare(
          `DELETE FROM raw_prop_allowed_values WHERE session_id = ? AND component_id = ? AND prop_name = ?`,
        );
        const insertAV = db.prepare(
          `INSERT OR IGNORE INTO raw_prop_allowed_values (session_id, component_id, prop_name, position, value)
           VALUES (?, ?, ?, ?, ?)`,
        );
        const deletedKeys = new Set<string>();
        for (const av of relevantAV) {
          const key = `${av.component_id}::${av.prop_name}`;
          if (!deletedKeys.has(key)) {
            deleteAV.run(sessionId, av.component_id, av.prop_name);
            deletedKeys.add(key);
          }
          insertAV.run(sessionId, av.component_id, av.prop_name, av.position, av.value);
        }
      }
    }

    if (options?.preserveStatus && statusSnapshot.length > 0) {
      const restoreStatus = db.prepare(
        `UPDATE raw_components SET status = ?, reject_reason = ?
         WHERE session_id = ? AND component_id = ?`,
      );
      for (const snapshot of statusSnapshot) {
        restoreStatus.run(snapshot.status, snapshot.reject_reason, sessionId, snapshot.component_id);
      }
    }

    if (options?.status) {
      db.prepare('UPDATE raw_components SET status = ? WHERE session_id = ?').run(options.status, sessionId);
    }
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    if (ownsTransaction) db.exec('COMMIT');
  } catch (e) {
    if (ownsTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

export type RawComponentWithId = Omit<RawComponentDefinition, 'sourcePath'> & {
  component_id: string;
};

export function loadRawComponents(
  db: DatabaseSync,
  sessionId: string,
  allowedNames?: Set<string>,
  componentIds?: ReadonlySet<string>,
  options: RawComponentReadOptions = {},
): RawComponentWithId[] {
  return profileImportSync(
    'raw-components.load',
    () => loadRawComponentsCore(db, sessionId, allowedNames, componentIds, options),
    {
      componentCount: componentIds?.size ?? allowedNames?.size,
      component: allowedNames?.size === 1 ? allowedNames.values().next().value : undefined,
    },
  );
}

function loadRawComponentsCore(
  db: DatabaseSync,
  sessionId: string,
  allowedNames?: Set<string>,
  componentIds?: ReadonlySet<string>,
  options: RawComponentReadOptions = {},
): RawComponentWithId[] {
  const admission = profileImportSync(
    'raw-components.admission',
    () => new RawComponentReadAdmission(db, sessionId, allowedNames, componentIds, options),
  );
  const rows = <T>(query: string) => profileImportSync('raw-components.rows', () => admission.rows<T>(query));
  try {
    if (!admission.hasRows) return [];
    const components = rows<{
      component_id: string;
      name: string;
      source: string;
      framework: string;
      extraction_confidence: number | null;
      needs_review: number;
    }>(
      `SELECT component_id, name, source, framework, extraction_confidence, needs_review
     FROM raw_components WHERE ${admission.where} ORDER BY rowid`,
    );
    const reviewReasons = rows<{ component_id: string; reason: string }>(
      `SELECT component_id, reason FROM component_signals
     WHERE category = 'review' AND ${admission.where} ORDER BY component_id, reason`,
    );
    const props = rows<{
      component_id: string;
      name: string;
      type: string;
      required: number;
      category: string | null;
      default_value: string | null;
      description: string | null;
      token_reference: string | null;
      position: number;
      rationale: string | null;
      source_start_line: number | null;
      source_end_line: number | null;
      source_shape: string | null;
      omission_proof_json: string | null;
    }>(
      `SELECT component_id, name, type, required, category, default_value, description, token_reference, position,
            rationale, source_start_line, source_end_line, source_shape, omission_proof_json
     FROM raw_props WHERE ${admission.where} ORDER BY component_id, position`,
    );
    const allowedValues = rows<{
      component_id: string;
      prop_name: string;
      position: number;
      value: string;
    }>(
      `SELECT component_id, prop_name, position, value
     FROM raw_prop_allowed_values WHERE ${admission.where} ORDER BY component_id, prop_name, position`,
    );
    const slots = rows<{
      component_id: string;
      name: string;
      is_default: number;
      description: string | null;
      position: number;
    }>(
      `SELECT component_id, name, is_default, description, position
     FROM raw_slots WHERE ${admission.where} ORDER BY component_id, position`,
    );
    const allowedComponents = rows<{
      component_id: string;
      slot_name: string;
      child_name: string;
    }>(
      `SELECT component_id, slot_name, child_name
     FROM (${SLOT_CHILD_NAMES_SQL}) WHERE ${admission.where} ORDER BY component_id, slot_name, child_name`,
    );
    admission.check();
    profileImportSync('raw-components.source-open', () =>
      assertCapturedSourceReadable(db, sessionId, { signal: options.signal }),
    );

    const propsByComponent = indexRowsByKey(props, (p) => p.component_id);
    const allowedValuesByProp = indexRowsByKey(allowedValues, (av) => `${av.component_id}::${av.prop_name}`);
    const slotsByComponent = indexRowsByKey(slots, (s) => s.component_id);
    const allowedComponentsBySlot = indexRowsByKey(allowedComponents, (ac) => `${ac.component_id}::${ac.slot_name}`);
    const reviewReasonsByComponent = indexRowsByKey(reviewReasons, (r) => r.component_id);

    return profileImportSync('raw-components.assemble', () =>
      components.map((c): RawComponentWithId => {
        admission.check();
        return {
          component_id: c.component_id,
          name: c.name,
          source: c.source,
          framework: c.framework as RawComponentDefinition['framework'],
          extractionConfidence: c.extraction_confidence ?? null,
          reviewReasons: (reviewReasonsByComponent.get(c.component_id) ?? []).map((r) => r.reason),
          needsReview: Boolean(c.needs_review),
          componentEvidenceReadStatus: 'unknown-legacy',
          sourceEvidenceReadStatus: 'unknown-legacy',
          props: (propsByComponent.get(c.component_id) ?? []).map((p): RawPropDefinition => {
            admission.check();
            const av = allowedValuesByProp.get(`${c.component_id}::${p.name}`);
            const prop: RawPropDefinition = {
              name: p.name,
              type: p.type,
              required: Boolean(p.required),
            };
            if (p.category !== null) prop.category = p.category as RawPropDefinition['category'];
            if (p.default_value !== null) prop.defaultValue = p.default_value;
            if (p.description !== null) prop.description = p.description;
            if (p.token_reference !== null) prop.tokenReference = p.token_reference;
            if (av && av.length > 0) prop.allowedValues = av.map((v) => v.value);
            if (p.source_start_line !== null) prop.sourceStartLine = p.source_start_line;
            if (p.source_end_line !== null) prop.sourceEndLine = p.source_end_line;
            if (p.source_shape !== null)
              prop.sourceShape = JSON.parse(p.source_shape) as RawPropDefinition['sourceShape'];
            const omissionProof = loadOmissionProof(p.omission_proof_json);
            if (omissionProof) prop.omissionProof = omissionProof;
            return prop;
          }),
          slots: (slotsByComponent.get(c.component_id) ?? []).map((s): RawSlotDefinition => {
            admission.check();
            const ac = allowedComponentsBySlot.get(`${c.component_id}::${s.name}`);
            const slot: RawSlotDefinition = {
              name: s.name,
              isDefault: Boolean(s.is_default),
            };
            if (s.description !== null) slot.description = s.description;
            if (ac && ac.length > 0) slot.allowedComponents = ac.map((v) => v.child_name);
            return slot;
          }),
        };
      }),
    );
  } finally {
    admission.close();
  }
}

// Maximum source excerpt size used when building persisted agent context.
// convention for bounding inlined source in an agent prompt.
const MAX_COMPONENT_SOURCE_CHARS = 8_000;
// Maximum sibling-file count used when building persisted agent context.
// MAX_SIBLING_SNIPPET_CHARS conventions — small, purpose-built duplicate
// rather than importing that module's SelectionContext machinery, which is
// built for the internal generation context.
const MAX_SIBLING_FILES = 5;
const MAX_SIBLING_SNIPPET_CHARS = 1_200;
// A type-declaring sibling (e.g. `*.types.ts`) needs a bigger budget than a
// styles module — the styles-module budget can cut mid-array.
const MAX_TYPE_DECLARING_SIBLING_CHARS = 4_000;
// Caps how many siblings get the enlarged budget, since a type is usually
// declared in only one or two files.
const MAX_ENLARGED_SIBLINGS = 2;
// A token-resolution map sometimes lives behind a component that itself
// re-exports another component's prop (A imports B, B imports B's own
// styles module) rather than beside the component being classified. Two hops
// covers "the component's own imports" plus "those imports' own imports"
// without walking the whole dependency graph.
const MAX_SIBLING_DEPTH = 2;
// Caps total files read while *discovering* candidates (before the
// MAX_SIBLING_FILES inlining cap applies), independent of how many end up
// inlined — bounds cost when a hop-1 import is a barrel file with many
// re-exports, each of which would otherwise be walked for a second hop.
const MAX_SIBLING_CANDIDATES_EXPLORED = 25;
const RELATIVE_IMPORT_PATTERN = /from\s+['"](\.[^'"]+)['"]/g;
const SIBLING_FILE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx'];
// TS node16/nodenext/bundler resolution requires the *emitted* extension in
// the specifier (`./Badge.types.js` for a file named `Badge.types.ts`).
const TS_ESM_EXTENSION_REWRITES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['.js', ['.ts', '.tsx', '.js', '.jsx']],
  ['.jsx', ['.tsx', '.jsx']],
  ['.mjs', ['.mts', '.mjs']],
  ['.cjs', ['.cts', '.cjs']],
];

// Candidate source paths for a specifier with an emitted extension, else [].
function rewrittenSourcePaths(basePath: string): string[] {
  for (const [emitted, sources] of TS_ESM_EXTENSION_REWRITES) {
    if (!basePath.endsWith(emitted)) continue;
    const stem = basePath.slice(0, -emitted.length);
    return sources.map((ext) => `${stem}${ext}`);
  }
  return [];
}

// A prop typed as a named alias (`variant: BadgeVariantS1`) carries none of
// its own members — the type name is a search name too, so we can window on it.
const IDENTIFIER_PATTERN = /[A-Za-z_$][A-Za-z0-9_$]*/g;

function identifiersIn(propTypes: string[]): string[] {
  const names = new Set<string>();
  for (const propType of propTypes) {
    for (const match of propType.matchAll(IDENTIFIER_PATTERN)) names.add(match[0]);
  }
  return [...names];
}

// Whether this file is where one of these names is declared, as opposed to a
// file that merely mentions it in a signature.
function declaresAnyType(text: string, typeNames: string[]): boolean {
  return typeNames.some((name) =>
    new RegExp(`\\b(?:type|interface|enum|const|class)\\s+${escapeForRegExp(name)}\\b`).test(text),
  );
}

function extractRelativeImportPaths(sourceText: string): string[] {
  const specifiers = new Set<string>();
  for (const match of sourceText.matchAll(RELATIVE_IMPORT_PATTERN)) {
    if (match[1]) specifiers.add(match[1]);
  }
  return [...specifiers];
}

// Tries the specifier as a file directly, then with each known extension,
// then as a directory's index file — same resolution order as Node's own
// extension-less relative import resolution.
async function resolveRelativeImport(specifier: string, fromDir: string): Promise<string | undefined> {
  const basePath = resolve(fromDir, specifier);
  const candidates = [
    basePath,
    ...rewrittenSourcePaths(basePath),
    ...SIBLING_FILE_EXTENSIONS.map((ext) => `${basePath}${ext}`),
    ...SIBLING_FILE_EXTENSIONS.map((ext) => resolve(basePath, `index${ext}`)),
  ];
  for (const candidate of candidates) {
    try {
      await readFile(candidate, 'utf8');
      return candidate;
    } catch {
      // Not this candidate — try the next.
    }
  }
  return undefined;
}

// Resolves every relative specifier a file imports, in source order. Bare
// package specifiers (`react`, `@scope/pkg`) are deliberately not followed:
// on a monorepo they resolve to built `dist/` bundles, which fill sibling
// slots with minified output rather than the source line a classifier can
// cite.
async function resolveImportSpecifiers(sourceText: string, fromDir: string): Promise<string[]> {
  const resolvedPaths: string[] = [];
  for (const specifier of extractRelativeImportPaths(sourceText)) {
    const resolvedPath = await resolveRelativeImport(specifier, fromDir);
    if (resolvedPath) resolvedPaths.push(resolvedPath);
  }
  return resolvedPaths;
}

// Loads the content of files the component's source file relatively imports
// — either directly (e.g. a co-located `.styles.ts`), or transitively through
// a sibling that is itself imported (bounded by MAX_SIBLING_DEPTH). Token
// resolution logic (e.g. a variant-to-token map)
// sometimes lives behind a component that re-exports another component's
// prop rather than beside the component being classified, so a single hop
// of resolution can miss it. Breadth-first with a visited-set: a component
// that imports another which imports it back (or any other cycle) is
// walked exactly once. Returns the count of resolved candidates dropped
// once the inlining cap was hit, so callers can surface that truncation to
// the classifier instead of silently dropping evidence.
async function loadSiblingFiles(
  sourceText: string,
  sourcePath: string,
  propNames: string[],
  candidateTypeNames: string[] = [],
): Promise<{
  siblings: Array<{ path: string; content: string }>;
  truncatedCount: number;
  /** Prop names with at least one use that fell outside a sibling's excerpt budget. */
  usesNotShown: string[];
  /** The candidate type names that the component's own source or a discovered sibling declares. */
  declaredTypeNames: string[];
}> {
  const visited = new Set<string>([resolve(sourcePath)]);
  const discovered: Array<{ path: string; content: string }> = [];

  let frontier: Array<{ text: string; dir: string }> = [{ text: sourceText, dir: dirname(sourcePath) }];

  for (let hop = 0; hop < MAX_SIBLING_DEPTH && discovered.length < MAX_SIBLING_CANDIDATES_EXPLORED; hop++) {
    const nextFrontier: Array<{ text: string; dir: string }> = [];

    for (const node of frontier) {
      if (discovered.length >= MAX_SIBLING_CANDIDATES_EXPLORED) break;

      const resolvedPaths = await resolveImportSpecifiers(node.text, node.dir);
      for (const resolvedPath of resolvedPaths) {
        if (visited.has(resolvedPath)) continue;
        visited.add(resolvedPath);
        if (discovered.length >= MAX_SIBLING_CANDIDATES_EXPLORED) break;

        let content: string;
        try {
          content = await readFile(resolvedPath, 'utf8');
        } catch {
          // Resolved but became unreadable between the resolve check and this read — skip it.
          continue;
        }
        discovered.push({ path: resolvedPath, content });
        nextFrontier.push({ text: content, dir: dirname(resolvedPath) });
      }
    }

    frontier = nextFrontier;
  }

  // Only the type names some file in hand declares are worth windowing on;
  // the rest have no declaration to find (see IDENTIFIER_PATTERN above).
  const inHand = [sourceText, ...discovered.map((d) => d.content)];
  const declaredTypeNames = candidateTypeNames.filter((name) => inHand.some((text) => declaresAnyType(text, [name])));

  // Excerpts are windowed around the prop names rather than cut from the
  // head: a styles module's first lines are imports, and the line that decides
  // a prop's classification is wherever that prop is interpolated.
  const usesNotShown = new Set<string>();
  const searchNames = [...new Set([...propNames, ...declaredTypeNames])];
  let enlarged = 0;
  const siblings = discovered.slice(0, MAX_SIBLING_FILES).map((d) => {
    const enlarge = enlarged < MAX_ENLARGED_SIBLINGS && declaresAnyType(d.content, declaredTypeNames);
    if (enlarge) enlarged++;
    const budget = enlarge ? MAX_TYPE_DECLARING_SIBLING_CHARS : MAX_SIBLING_SNIPPET_CHARS;
    const excerpt = excerptAroundNames(d.content, searchNames, budget);
    for (const name of excerpt.usesNotShown) usesNotShown.add(name);
    return { path: d.path, content: excerpt.content };
  });
  const truncatedCount = Math.max(0, discovered.length - MAX_SIBLING_FILES);

  return {
    siblings,
    truncatedCount,
    usesNotShown: propNames.filter((name) => usesNotShown.has(name)),
    declaredTypeNames,
  };
}

// Reads and inlines real file content here, at the last point this pipeline
// has local filesystem access — the map-tokens/generate-components agent
// invocations are deliberately filesystem-free (stdout-only tool-call
// protocol), so a bare path is useless to them. Read failures (file moved or
// deleted since extraction) resolve to `content: null`, not a thrown error —
// callers fall back to inferring from the prop name and $token.kind alone.
export async function loadComponentSourceRef(
  name: string,
  sourcePath: string,
  propNames: string[] = [],
  propTypes: string[] = [],
): Promise<ComponentSourceRef> {
  let content: string | null = null;
  let siblingFiles: Array<{ path: string; content: string }> = [];
  let truncatedSiblingCount = 0;
  const usesNotShown = new Set<string>();
  try {
    const rawText = await readFile(sourcePath, 'utf8');
    // Siblings first: the component's own excerpt is keyed on the same
    // declared-type-name set.
    let siblingUsesNotShown: string[];
    let declaredTypeNames: string[];
    ({
      siblings: siblingFiles,
      truncatedCount: truncatedSiblingCount,
      usesNotShown: siblingUsesNotShown,
      declaredTypeNames,
    } = await loadSiblingFiles(rawText, sourcePath, propNames, identifiersIn(propTypes)));
    // Prop names locate the *use* of a prop; the declared type names locate
    // the *members* the classifier has to emit. Both are needed.
    const mainExcerpt = excerptAroundNames(
      rawText,
      [...new Set([...propNames, ...declaredTypeNames])],
      MAX_COMPONENT_SOURCE_CHARS,
    );
    content = mainExcerpt.content;
    for (const name of mainExcerpt.usesNotShown) usesNotShown.add(name);
    for (const name of siblingUsesNotShown) usesNotShown.add(name);
  } catch {
    // File no longer exists or unreadable — leave content null.
  }
  const ref: ComponentSourceRef = { component: name, sourcePath, content };
  if (siblingFiles.length > 0) ref.siblingFiles = siblingFiles;
  if (truncatedSiblingCount > 0) ref.truncatedSiblingCount = truncatedSiblingCount;
  const notShown = propNames.filter((name) => usesNotShown.has(name));
  if (notShown.length > 0) ref.usesNotShown = notShown;
  return ref;
}

export interface ComponentKey {
  id: string;
  key: string;
  file: string;
}

export function loadComponentKeys(db: DatabaseSync, sessionId: string): ComponentKey[] {
  return db
    .prepare(
      `SELECT c.component_id AS id, ${exportKeySql('c')} AS key, c.source AS file FROM raw_components c WHERE c.session_id = ? ORDER BY c.rowid`,
    )
    .all(sessionId)
    .map((row) => ({ ...row })) as unknown as ComponentKey[];
}

export async function loadComponentSourceRefs(db: DatabaseSync, sessionId: string): Promise<ComponentSourceRef[]> {
  const rows = db
    .prepare(
      `SELECT c.component_id, ${exportKeySql('c')} AS name, c.source FROM raw_components c WHERE c.session_id = ? AND c.status = 'generated' ORDER BY c.rowid`,
    )
    .all(sessionId) as Array<{
    component_id: string;
    name: string;
    source: string;
  }>;
  const propsFor = db.prepare(
    `SELECT name, type FROM raw_props WHERE session_id = ? AND component_id = ? ORDER BY position`,
  );

  return Promise.all(
    rows.map((r) => {
      const props = propsFor.all(sessionId, r.component_id) as Array<{
        name: string;
        type: string;
      }>;
      return loadComponentSourceRef(
        r.name,
        r.source,
        props.map((p) => p.name),
        props.map((p) => p.type),
      );
    }),
  );
}

export function renameEmptySlots(
  db: DatabaseSync,
  sessionId: string,
  componentId: string,
  componentName: string,
  slotCount: number,
): {
  renames: Array<{ oldName: string; newName: string }>;
  warnings: string[];
} {
  const emptySlots = db
    .prepare(
      `SELECT name, position FROM raw_slots
       WHERE session_id = ? AND component_id = ? AND trim(name) = ''
       ORDER BY position`,
    )
    .all(sessionId, componentId) as Array<{ name: string; position: number }>;

  if (emptySlots.length === 0) return { renames: [], warnings: [] };

  const renames: Array<{ oldName: string; newName: string }> = [];
  const warnings: string[] = [];

  const rename = db.prepare(
    `UPDATE raw_slots SET name = ? WHERE session_id = ? AND component_id = ? AND name = ? AND position = ?`,
  );
  const renameLinks = db.prepare(
    `UPDATE component_links SET slot_name = ? WHERE session_id = ? AND parent_id = ? AND kind = 'slot' AND slot_name = ?`,
  );

  db.exec('BEGIN');
  try {
    for (const slot of emptySlots) {
      const newName = slotCount === 1 ? 'children' : `slot_${slot.position}`;
      rename.run(newName, sessionId, componentId, slot.name, slot.position);
      renameLinks.run(newName, sessionId, componentId, slot.name);
      renames.push({ oldName: slot.name, newName });
      warnings.push(
        `${componentName}: slot at position ${slot.position} had empty name — renamed to "${newName}" for classification`,
      );
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  return { renames, warnings };
}

function parseReviewReasons(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(parsed) ? parsed.filter((reason): reason is string => typeof reason === 'string') : [];
  } catch {
    // A malformed historical value should not prevent callers from loading.
    return [];
  }
}

const CLEAR_PROP_SQL = `UPDATE raw_props
     SET cdf_type = CASE WHEN type = 'boolean' THEN 'boolean' ELSE 'string' END,
         cdf_category = 'unattached',
         cdf_token_kind = NULL,
         cdf_structure = NULL,
         required = 0,
         rationale = ?
     WHERE session_id = ? AND component_id = ? AND name = ?`;

export function unattachModelProp(
  db: DatabaseSync,
  sessionId: string,
  ownerId: string,
  prop: string,
  { keepProp = false }: { keepProp?: boolean } = {},
): void {
  db.prepare(
    `DELETE FROM components WHERE session_id = ? AND component_id IN (
       SELECT child_id FROM component_links WHERE session_id = ? AND parent_id = ? AND kind = 'model' AND slot_name = ?)`,
  ).run(sessionId, sessionId, ownerId, prop);
  if (!keepProp) db.prepare(CLEAR_PROP_SQL).run('Model removed in review.', sessionId, ownerId, prop);
}

export type SavedCDFComponent = { componentId: string; key: string; entry: CDFComponentEntry };

export function storeCDFComponents(db: DatabaseSync, sessionId: string, components: Array<SavedCDFComponent>): void {
  const now = new Date().toISOString();

  const updateComp = db.prepare(
    `UPDATE raw_components SET status = 'generated', description = ? WHERE session_id = ? AND component_id = ?`,
  );
  const insertIdentity = prepareComponentInsert(db);
  const updateProp = db.prepare(
    `UPDATE raw_props SET cdf_type = ?, cdf_category = ?, cdf_token_kind = ?, cdf_structure = ?, required = ?, description = ? WHERE session_id = ? AND component_id = ? AND name = ?`,
  );
  const deleteAllowedValues = db.prepare(
    `DELETE FROM raw_prop_allowed_values WHERE session_id = ? AND component_id = ? AND prop_name = ?`,
  );
  const insertAllowedValue = db.prepare(
    `INSERT INTO raw_prop_allowed_values (session_id, component_id, prop_name, value, position)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const updateDefault = db.prepare(
    `UPDATE raw_props SET default_value = ? WHERE session_id = ? AND component_id = ? AND name = ?`,
  );
  const readDefault = db.prepare(
    'SELECT default_value FROM raw_props WHERE session_id = ? AND component_id = ? AND name = ?',
  );
  const writeSlotLink = prepareSlotLinkWrite(db);
  const writeReferenceSignal = prepareReferenceSignalWrite(db);
  const readSlotLinks = db.prepare(
    `SELECT slot_name, child_id, child_name, decided_by FROM (${SLOT_LINKS_SQL}) WHERE session_id = ? AND component_id = ?`,
  );
  type SlotChild = { childId: string; decidedBy: LinkDecider };
  const pendingSlots: Array<{
    componentId: string;
    slotName: string;
    names: readonly string[];
    existing: ReadonlyMap<string, SlotChild[]>;
  }> = [];
  const deleteTokenPaths = db.prepare(
    `DELETE FROM raw_prop_token_paths WHERE session_id = ? AND component_id = ? AND prop_name = ?`,
  );
  const insertTokenPath = db.prepare(
    `INSERT INTO raw_prop_token_paths (session_id, component_id, prop_name, source, position, path)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  // storeCDFComponents is only reached from the review editor, so a list written
  // here is a person's decision and is recorded as such.
  const writeTokenPaths = (componentId: string, propName: string, paths: string[]) => {
    deleteTokenPaths.run(sessionId, componentId, propName);
    paths.forEach((path, position) => insertTokenPath.run(sessionId, componentId, propName, 'review', position, path));
  };
  const insertStringAllowedValues = (componentId: string, propName: string, values: readonly unknown[]) =>
    values
      .filter((value): value is string => typeof value === 'string')
      .forEach((value, position) => insertAllowedValue.run(sessionId, componentId, propName, value, position));
  const deleteSlots = db.prepare(`DELETE FROM raw_slots WHERE session_id = ? AND component_id = ?`);
  const readExistingSlotDefaults = db.prepare(
    `SELECT name, is_default FROM raw_slots WHERE session_id = ? AND component_id = ?`,
  );
  const insertSlotOnUpdate = db.prepare(
    `INSERT INTO raw_slots (session_id, component_id, name, is_default, required, description, position)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const readStored = db.prepare('SELECT status FROM raw_components WHERE session_id = ? AND component_id = ?');
  const readModelSlots = db.prepare(
    `SELECT DISTINCT l.slot_name, p.description FROM component_links l
     JOIN raw_props p ON p.session_id = l.session_id AND p.component_id = l.parent_id AND p.name = l.slot_name
     WHERE l.session_id = ? AND l.parent_id = ? AND l.kind = 'model'`,
  );
  const updateModelSlotDescription = db.prepare(
    'UPDATE raw_props SET description = ? WHERE session_id = ? AND component_id = ? AND name = ?',
  );
  const storeModelSlots = (
    componentId: string,
    entry: CDFComponentEntry,
    slots: ReadonlyMap<string, string | null>,
  ) => {
    for (const [slot, description] of slots) {
      const reviewed = entry.$slots?.[slot];
      if (!reviewed) {
        unattachModelProp(db, sessionId, componentId, slot, { keepProp: Object.hasOwn(entry.$properties, slot) });
        continue;
      }
      const next = reviewed.$description ?? null;
      if (next !== description) updateModelSlotDescription.run(next, sessionId, componentId, slot);
    }
  };
  const updateHeldDraft = db.prepare(
    'UPDATE raw_components SET cdf_schema = ? WHERE session_id = ? AND component_id = ?',
  );

  const ownsTransaction = !db.isTransaction;
  if (ownsTransaction) db.exec('BEGIN');
  try {
    for (const { componentId, key, entry } of components) {
      const stored = readStored.get(sessionId, componentId) as { status: string } | undefined;
      if (stored?.status === 'held') {
        updateHeldDraft.run(JSON.stringify(entry), sessionId, componentId);
        continue;
      }
      if (stored) {
        updateComp.run(entry.$description ?? null, sessionId, componentId);
        const modelSlots = new Map(
          (readModelSlots.all(sessionId, componentId) as Array<{ slot_name: string; description: string | null }>).map(
            (row) => [row.slot_name, row.description],
          ),
        );
        const heldByModel = (name: string) => modelSlots.has(name) && !!entry.$slots?.[name];

        for (const [propName, prop] of Object.entries(entry.$properties)) {
          if (heldByModel(propName)) continue;
          updateProp.run(
            prop.$type,
            prop.$category,
            prop['$token.kind'] ?? null,
            serializeCdfStructure(prop),
            prop.$required ? 1 : 0,
            prop.$description ?? null,
            sessionId,
            componentId,
            propName,
          );
          const isTokenProp = prop.$type === 'token' && prop.$category === 'design';
          if (!isTokenProp) {
            deleteAllowedValues.run(sessionId, componentId, propName);
            insertStringAllowedValues(componentId, propName, prop.$values ?? []);
          }
          if (!isTokenProp)
            updateDefault.run(
              prop.$default === undefined
                ? clearedDefault(readDefault.get(sessionId, componentId, propName) as StoredDefault)
                : typeof prop.$default === 'string'
                  ? prop.$default
                  : JSON.stringify(prop.$default),
              sessionId,
              componentId,
              propName,
            );
          if (isTokenProp) {
            // Reconcile the persisted mapping even when the property omits
            // the field: omission is the dismiss/unrestricted state.
            writeTokenPaths(componentId, propName, prop['$token.allowed'] ?? []);
          }
        }

        const existingDefaults = new Map<string, number>(
          (
            readExistingSlotDefaults.all(sessionId, componentId) as Array<{
              name: string;
              is_default: number;
            }>
          ).map((r) => [r.name, r.is_default]),
        );
        const existing = new Map<string, SlotChild[]>();
        for (const link of readSlotLinks.all(sessionId, componentId) as Array<{
          slot_name: string;
          child_id: string;
          child_name: string;
          decided_by: LinkDecider;
        }>) {
          const key = JSON.stringify([link.slot_name, link.child_name]);
          existing.set(key, [...(existing.get(key) ?? []), { childId: link.child_id, decidedBy: link.decided_by }]);
        }
        deleteSlotLinks(db, sessionId, componentId);
        deleteReferenceSignals(db, sessionId, componentId);
        deleteSlots.run(sessionId, componentId);
        storeModelSlots(componentId, entry, modelSlots);
        let slotPos = 0;
        for (const [slotName, slot] of Object.entries(entry.$slots ?? {})) {
          if (heldByModel(slotName)) continue;
          const isDefault = existingDefaults.get(slotName) ?? 0;
          insertSlotOnUpdate.run(
            sessionId,
            componentId,
            slotName,
            isDefault,
            slot.$required ? 1 : 0,
            slot.$description ?? null,
            slotPos++,
          );
          if (slot.$allowedComponents?.length)
            pendingSlots.push({ componentId, slotName, names: slot.$allowedComponents, existing });
        }
      } else {
        insertIdentity(sessionId, componentId);
        db.prepare(
          `INSERT INTO raw_components (session_id, component_id, name, source, framework, extracted_at, status, description)
           VALUES (?, ?, ?, '', 'react', ?, 'generated', ?)`,
        ).run(sessionId, componentId, key, now, entry.$description ?? null);

        let position = 0;
        for (const [propName, prop] of Object.entries(entry.$properties)) {
          db.prepare(
            `INSERT OR REPLACE INTO raw_props
               (session_id, component_id, name, type, required, category, default_value, description, token_reference, position, cdf_type, cdf_category, cdf_token_kind, cdf_structure)
             VALUES (?, ?, ?, '', ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)`,
          ).run(
            sessionId,
            componentId,
            propName,
            prop.$required ? 1 : 0,
            position++,
            prop.$type,
            prop.$category,
            prop['$token.kind'] ?? null,
            serializeCdfStructure(prop),
          );
          if (prop.$values && prop.$values.length > 0) insertStringAllowedValues(componentId, propName, prop.$values);
          if (prop.$type === 'token' && prop.$category === 'design') {
            writeTokenPaths(componentId, propName, prop['$token.allowed'] ?? []);
          }
        }

        let slotPos = 0;
        for (const [slotName, slot] of Object.entries(entry.$slots ?? {})) {
          db.prepare(
            `INSERT OR REPLACE INTO raw_slots
               (session_id, component_id, name, is_default, required, description, position)
             VALUES (?, ?, ?, 0, ?, ?, ?)`,
          ).run(sessionId, componentId, slotName, slot.$required ? 1 : 0, slot.$description ?? null, slotPos++);
          if (slot.$allowedComponents?.length)
            pendingSlots.push({ componentId, slotName, names: slot.$allowedComponents, existing: new Map() });
        }
      }
    }

    const references: ComponentReferences =
      pendingSlots.length > 0 ? sessionComponentReferences(db, sessionId) : new Map();
    for (const { componentId, slotName, names, existing } of pendingSlots)
      for (const name of new Set(names)) {
        const children =
          existing.get(JSON.stringify([slotName, name])) ??
          references.get(name)?.map((childId) => ({ childId, decidedBy: 'user' as const }));
        if (!children) writeReferenceSignal(sessionId, componentId, slotName, name);
        else
          for (const { childId, decidedBy } of children)
            writeSlotLink(sessionId, componentId, slotName, childId, decidedBy);
      }

    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    if (ownsTransaction) db.exec('COMMIT');
  } catch (e) {
    if (ownsTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

const CLEARED_DEFAULT = 'null';
const EMPTY_SOURCE_DEFAULTS: ReadonlySet<string> = new Set([CLEARED_DEFAULT, 'undefined']);

type StoredDefault = { default_value: string | null } | undefined;

function clearedDefault(stored: StoredDefault): string | null {
  const value = stored?.default_value ?? null;
  return value === null || value === '' || isEmptySourceDefault(value) ? value : CLEARED_DEFAULT;
}

export function isEmptySourceDefault(value: string): boolean {
  return EMPTY_SOURCE_DEFAULTS.has(value.trim());
}

export function loadCDFComponents(
  db: DatabaseSync,
  sessionId: string,
  componentIds?: readonly string[],
  { includeHeld = false, files }: { includeHeld?: boolean; files?: SourceTypeGraphFiles } = {},
): Array<SavedCDFComponent> {
  const only = componentIds ? `AND component_id IN (${componentIds.map(() => '?').join(',')})` : '';
  const ids = componentIds ?? [];
  const statuses = includeHeld ? "'generated', 'held'" : "'generated'";
  const components = db
    .prepare(
      `SELECT c.component_id, ${exportKeySql('c')} AS key, c.description, c.status, c.cdf_schema FROM raw_components c
       WHERE c.session_id = ? AND c.status IN (${statuses}) ${only} ORDER BY c.rowid`,
    )
    .all(sessionId, ...ids) as Array<{
    component_id: string;
    key: string;
    description: string | null;
    status: string;
    cdf_schema: string | null;
  }>;

  if (components.length === 0) return [];

  const props = db
    .prepare(
      `SELECT component_id, name, required, default_value, description,
              cdf_type, cdf_category, cdf_token_kind, cdf_structure, position
       FROM raw_props
       WHERE session_id = ? AND cdf_type IS NOT NULL ${only}
       ORDER BY component_id, position`,
    )
    .all(sessionId, ...ids) as Array<{
    component_id: string;
    name: string;
    required: number;
    default_value: string | null;
    description: string | null;
    cdf_type: string;
    cdf_category: string;
    cdf_token_kind: string | null;
    cdf_structure: string | null;
    position: number;
  }>;

  const allowedValues = db
    .prepare(
      `SELECT component_id, prop_name, value, position
       FROM raw_prop_allowed_values WHERE session_id = ? ${only} ORDER BY component_id, prop_name, position`,
    )
    .all(sessionId, ...ids) as Array<{
    component_id: string;
    prop_name: string;
    value: string;
    position: number;
  }>;

  const slots = db
    .prepare(
      `SELECT component_id, name, description, required FROM raw_slots WHERE session_id = ? ${only} ORDER BY component_id, position`,
    )
    .all(sessionId, ...ids) as Array<{
    component_id: string;
    name: string;
    description: string | null;
    required: number;
  }>;

  const allowedComponents = db
    .prepare(
      `SELECT component_id, slot_name, child_name
       FROM (${SLOT_CHILD_NAMES_SQL}) WHERE session_id = ? ${only} ORDER BY component_id, slot_name, child_name`,
    )
    .all(sessionId, ...ids) as Array<{
    component_id: string;
    slot_name: string;
    child_name: string;
  }>;

  const tokenPaths = db
    .prepare(
      `SELECT component_id, prop_name, position, path
       FROM raw_prop_token_paths WHERE session_id = ? ${only} ORDER BY component_id, prop_name, position`,
    )
    .all(sessionId, ...ids) as Array<{
    component_id: string;
    prop_name: string;
    position: number;
    path: string;
  }>;

  // The extracted source default stays in raw_props. This sidecar is only
  // consulted for CDF projection, after confirming it still names a matching
  // DTCG leaf in this session.
  const resolvedDefaultPaths = getRawTokenNamePaths(db, sessionId);
  const tokenTypeByPath = new Map(
    (
      db.prepare('SELECT path, type FROM raw_tokens WHERE session_id = ?').all(sessionId) as Array<{
        path: string;
        type: string;
      }>
    ).map((token) => [token.path, token.type]),
  );

  const propsByComponent = indexRowsByKey(props, (p) => p.component_id);
  const allowedValuesByProp = indexRowsByKey(allowedValues, (av) => `${av.component_id}::${av.prop_name}`);
  const slotsByComponent = indexRowsByKey(slots, (s) => s.component_id);
  const allowedComponentsBySlot = indexRowsByKey(allowedComponents, (ac) => `${ac.component_id}::${ac.slot_name}`);
  const tokenPathsByProp = indexRowsByKey(tokenPaths, (t) => `${t.component_id}::${t.prop_name}`);
  const toTokenPaths = (rows: typeof tokenPaths | undefined): string[] | undefined =>
    rows === undefined ? undefined : rows.map((r) => r.path);

  const generated: SavedCDFComponent[] = [];
  const loaded = components.map(({ component_id, key, description, status, cdf_schema }) => {
    if (status === 'held' && cdf_schema !== null)
      return { componentId: component_id, key, entry: readHeldDraft(cdf_schema) };
    const compProps = propsByComponent.get(component_id) ?? [];

    const $properties: CDFComponentEntry['$properties'] = {};
    for (const p of compProps) {
      if (!p.name.trim()) continue;
      const av = allowedValuesByProp.get(`${component_id}::${p.name}`);
      const propDef: CDFComponentEntry['$properties'][string] = {
        $type: p.cdf_type as CDFComponentEntry['$properties'][string]['$type'],
        $category: p.cdf_category as CDFComponentEntry['$properties'][string]['$category'],
        ...parseCdfStructure(p.cdf_structure),
      };
      if (p.required) propDef.$required = true;
      const isTokenProp = p.cdf_type === 'token' && p.cdf_category === 'design';
      const defaultReference = p.default_value;
      const resolvedDefault =
        isTokenProp && p.cdf_token_kind !== null && defaultReference !== null
          ? resolvedDefaultPaths[defaultReference]
          : undefined;
      const compatibleResolvedDefault =
        resolvedDefault !== undefined && tokenTypeByPath.get(resolvedDefault) === p.cdf_token_kind
          ? resolvedDefault
          : undefined;
      if (p.default_value !== null && !isEmptySourceDefault(p.default_value)) {
        if (p.cdf_type === 'boolean') {
          propDef.$default = p.default_value === 'true';
        } else {
          propDef.$default = compatibleResolvedDefault ?? p.default_value;
        }
      }
      if (p.description !== null) propDef.$description = p.description;
      // A token prop's options list is design token paths, written below. Its
      // extracted variant names stay in the session as scoping input only.
      if (!isTokenProp && av && av.length > 0) propDef.$values = av.map((v) => v.value);
      if (p.cdf_token_kind !== null) propDef['$token.kind'] = p.cdf_token_kind;
      if (isTokenProp) {
        const allowed = toTokenPaths(tokenPathsByProp.get(`${component_id}::${p.name}`));
        if (allowed !== undefined && allowed.length > 0) propDef['$token.allowed'] = allowed;
      }
      $properties[p.name] = propDef;
    }

    const compSlots = slotsByComponent.get(component_id) ?? [];
    const $slots: CDFComponentEntry['$slots'] = {};
    for (const s of compSlots) {
      if (!s.name.trim()) continue;
      const ac = allowedComponentsBySlot.get(`${component_id}::${s.name}`);
      const slotDef: NonNullable<CDFComponentEntry['$slots']>[string] = {};
      if (s.description !== null) slotDef.$description = s.description;
      if (s.required) slotDef.$required = true;
      if (ac && ac.length > 0) slotDef.$allowedComponents = ac.map((v) => v.child_name);
      $slots[s.name] = slotDef;
    }

    const entry: CDFComponentEntry = { $type: 'component', $properties };
    if (description !== null) entry.$description = description;
    if (Object.keys($slots).length > 0) entry.$slots = $slots;
    const component = { componentId: component_id, key, entry };
    generated.push(component);
    return component;
  });
  attachGeneratedModels(db, sessionId, generated, files);
  return loaded;
}

export type ScopeComponentRow = {
  name: string;
  componentId: string;
  source: string;
  aiDecision: 'accepted' | 'rejected' | null;
  aiReason: string | null;
  needsReview: boolean;
  slots: Array<{ name: string; allowedComponentIds: string[] }>;
  models: Array<{ property: string; name: string }>;
};

const NON_AUTHORABLE = 'non-authorable:';

export function loadScopeComponents(db: DatabaseSync, sessionId: string): ScopeComponentRow[] {
  const rows = db
    .prepare(
      `SELECT c.name, ${exportKeySql('c')} AS key, c.component_id, c.source, c.status, c.reject_reason, c.needs_review,
         (SELECT substr(min(s.reason), length('${NON_AUTHORABLE}') + 1) FROM component_signals s
          WHERE s.session_id = c.session_id AND s.component_id = c.component_id AND s.category = 'review'
            AND s.reason LIKE '${NON_AUTHORABLE}%') AS non_authorable
       FROM raw_components c
       WHERE c.session_id = ? AND c.status IN ('extracted', 'accepted', 'rejected')
       ORDER BY c.name, c.component_id`,
    )
    .all(sessionId) as Array<{
    name: string;
    key: string;
    component_id: string;
    source: string;
    status: string;
    reject_reason: string | null;
    needs_review: number;
    non_authorable: string | null;
  }>;

  if (rows.length === 0) return [];

  const slotRows = db
    .prepare(
      `SELECT component_id, name, position
       FROM raw_slots WHERE session_id = ? ORDER BY component_id, position`,
    )
    .all(sessionId) as Array<{
    component_id: string;
    name: string;
    position: number;
  }>;
  const scoped = new Set(rows.map((r) => r.component_id));
  const allowedRows = (
    db
      .prepare(
        `SELECT parent_id, slot_name, child_id FROM component_links
         WHERE session_id = ? AND kind = 'slot' ORDER BY parent_id, slot_name, child_id`,
      )
      .all(sessionId) as Array<{ parent_id: string; slot_name: string; child_id: string }>
  ).filter((link) => scoped.has(link.child_id));

  const modelRows = loadModelInputs(db, sessionId).filter((input) => !input.stale);

  const slotsByComponent = indexRowsByKey(slotRows, (s) => s.component_id);
  const modelsByComponent = indexRowsByKey(modelRows, (m) => m.componentId);
  const allowedBySlot = indexRowsByKey(allowedRows, (a) => `${a.parent_id}::${a.slot_name}`);

  return rows.map((r) => {
    return {
      name: r.name,
      componentId: r.component_id,
      source: r.source,
      aiDecision: r.status === 'accepted' ? 'accepted' : r.status === 'rejected' ? 'rejected' : null,
      aiReason: r.reject_reason ?? r.non_authorable,
      needsReview: Boolean(r.needs_review),
      slots: (slotsByComponent.get(r.component_id) ?? []).map((s) => ({
        name: s.name,
        allowedComponentIds: (allowedBySlot.get(`${r.component_id}::${s.name}`) ?? []).map((a) => a.child_id),
      })),
      models: (modelsByComponent.get(r.component_id) ?? []).map((m) => ({
        property: m.name,
        name: modelLabel(r.key, m.name),
      })),
    };
  });
}

export function rejectGeneratedComponents(db: DatabaseSync, sessionId: string, componentIds: readonly string[]): void {
  if (componentIds.length === 0) return;
  const placeholders = componentIds.map(() => '?').join(',');
  db.prepare(
    `UPDATE raw_components SET status = 'generate-rejected' WHERE session_id = ? AND component_id IN (${placeholders})`,
  ).run(sessionId, ...componentIds);
}

export function applyScopeDecisions(
  db: DatabaseSync,
  sessionId: string,
  decisions: { accepted: string[]; rejected: string[] },
): void {
  const now = new Date().toISOString();
  const acceptedSet = new Set(decisions.accepted);
  const accepted = [...acceptedSet];
  const rejected = [...new Set(decisions.rejected)].filter((id) => !acceptedSet.has(id));
  if (rejected.length > 0) {
    const placeholders = rejected.map(() => '?').join(',');
    db.prepare(
      `UPDATE raw_components SET status = 'rejected' WHERE session_id = ? AND component_id IN (${placeholders})`,
    ).run(sessionId, ...rejected);
  }
  if (accepted.length > 0) {
    const placeholders = accepted.map(() => '?').join(',');
    db.prepare(
      `UPDATE raw_components SET status = 'generated', reject_reason = NULL WHERE session_id = ? AND component_id IN (${placeholders})`,
    ).run(sessionId, ...accepted);
  }
  db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
}

export function findLatestSessionForCommand(db: DatabaseSync, command: CommandName): string | null {
  return getLatestCompletedSessionForCommand(db, command);
}

export function seedCDFFromPriorSession(db: DatabaseSync, targetSessionId: string): number {
  const targetComponentIds = db
    .prepare(`SELECT component_id FROM raw_components WHERE session_id = ?`)
    .all(targetSessionId) as Array<{ component_id: string }>;

  if (targetComponentIds.length === 0) return 0;

  const placeholders = targetComponentIds.map(() => '?').join(',');
  const priorRow = db
    .prepare(
      `SELECT session_id FROM raw_props
       WHERE cdf_type IS NOT NULL AND session_id != ?
         AND component_id IN (${placeholders})
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(targetSessionId, ...targetComponentIds.map((r) => r.component_id)) as { session_id: string } | undefined;

  if (!priorRow) return 0;
  const priorSessionId = priorRow.session_id;

  const result = db
    .prepare(
      `UPDATE raw_props SET
       cdf_type = (SELECT p2.cdf_type FROM raw_props p2
                   WHERE p2.session_id = ? AND p2.component_id = raw_props.component_id
                   AND p2.name = raw_props.name AND p2.cdf_type IS NOT NULL),
       cdf_category = (SELECT p2.cdf_category FROM raw_props p2
                       WHERE p2.session_id = ? AND p2.component_id = raw_props.component_id
                       AND p2.name = raw_props.name AND p2.cdf_type IS NOT NULL),
       cdf_token_kind = (SELECT p2.cdf_token_kind FROM raw_props p2
                         WHERE p2.session_id = ? AND p2.component_id = raw_props.component_id
                         AND p2.name = raw_props.name AND p2.cdf_type IS NOT NULL),
       cdf_structure = (SELECT p2.cdf_structure FROM raw_props p2
                        WHERE p2.session_id = ? AND p2.component_id = raw_props.component_id
                        AND p2.name = raw_props.name AND p2.cdf_type IS NOT NULL)
     WHERE session_id = ? AND cdf_type IS NULL
       AND EXISTS (SELECT 1 FROM raw_props p2
                   WHERE p2.session_id = ? AND p2.component_id = raw_props.component_id
                   AND p2.name = raw_props.name AND p2.cdf_type IS NOT NULL)`,
    )
    .run(priorSessionId, priorSessionId, priorSessionId, priorSessionId, targetSessionId, priorSessionId);

  db.prepare(
    `UPDATE raw_components SET description = (
       SELECT c2.description FROM raw_components c2
       WHERE c2.session_id = ? AND c2.component_id = raw_components.component_id
       AND c2.description IS NOT NULL
     )
     WHERE session_id = ? AND description IS NULL
       AND EXISTS (SELECT 1 FROM raw_components c2
                   WHERE c2.session_id = ? AND c2.component_id = raw_components.component_id
                   AND c2.description IS NOT NULL)`,
  ).run(priorSessionId, targetSessionId, priorSessionId);

  if (result.changes > 0) {
    db.prepare(
      `INSERT OR IGNORE INTO raw_prop_allowed_values (session_id, component_id, prop_name, position, value)
       SELECT ?, av.component_id, av.prop_name, av.position, av.value
       FROM raw_prop_allowed_values av
       WHERE av.session_id = ?
         AND EXISTS (SELECT 1 FROM raw_props p
                     WHERE p.session_id = ? AND p.component_id = av.component_id
                     AND p.name = av.prop_name AND p.cdf_type IS NOT NULL)`,
    ).run(targetSessionId, priorSessionId, targetSessionId);
  }

  return Number(result.changes);
}

export function seedCDFFromPreviewResponse(
  db: DatabaseSync,
  sessionId: string,
  removedItems: ComponentTypeSummary[],
): number {
  if (removedItems.length === 0) return 0;

  let totalSeeded = 0;

  const updateStmt = db.prepare(
    `UPDATE raw_props
     SET cdf_type = ?, cdf_category = ?
     WHERE session_id = ? AND component_id = ? AND name = ? AND cdf_type IS NULL`,
  );

  for (const item of removedItems) {
    if (!item.fullProperties) continue;

    const componentId = boundComponentId(db, sessionId, item.id ?? item.name);
    if (!componentId) continue;

    const contentProps = new Set(item.contentProperties);
    const designProps = new Set(item.designProperties);

    for (const [propName, propSummary] of Object.entries(item.fullProperties)) {
      const cdfType = mapContentfulTypeToCdfType(propSummary.type);
      const cdfCategory = resolveCdfCategory(propSummary.category, propName, contentProps, designProps);
      const result = updateStmt.run(cdfType, cdfCategory, sessionId, componentId, propName);
      totalSeeded += Number(result.changes);
    }
  }

  return totalSeeded;
}

export function seedDefaultsFromChangedItems(
  db: DatabaseSync,
  sessionId: string,
  changedItems: Array<{ current: ComponentTypeSummary; proposed: object }>,
): number {
  if (changedItems.length === 0) return 0;

  let totalSeeded = 0;

  const updateDefaultStmt = db.prepare(
    `UPDATE raw_props SET default_value = ?
     WHERE session_id = ? AND component_id = ? AND name = ? AND default_value IS NULL`,
  );

  const updateCDFStmt = db.prepare(
    `UPDATE raw_props SET cdf_type = ?, cdf_category = ?
     WHERE session_id = ? AND component_id = ? AND name = ? AND cdf_type IS NULL`,
  );

  for (const { current } of changedItems) {
    if (!current.fullProperties) continue;

    const componentId = boundComponentId(db, sessionId, current.id ?? current.name);
    if (!componentId) continue;

    const contentProps = new Set(current.contentProperties);
    const designProps = new Set(current.designProperties);

    for (const [propName, propSummary] of Object.entries(current.fullProperties)) {
      if (propSummary.default !== undefined && propSummary.default !== null) {
        const defaultStr =
          typeof propSummary.default === 'string' ? propSummary.default : JSON.stringify(propSummary.default);
        const result = updateDefaultStmt.run(defaultStr, sessionId, componentId, propName);
        totalSeeded += Number(result.changes);
      }

      const cdfType = mapContentfulTypeToCdfType(propSummary.type);
      const cdfCategory = resolveCdfCategory(propSummary.category, propName, contentProps, designProps);
      const result = updateCDFStmt.run(cdfType, cdfCategory, sessionId, componentId, propName);
      totalSeeded += Number(result.changes);
    }
  }

  return totalSeeded;
}

export function backfillUnclassifiedProps(db: DatabaseSync, sessionId: string): number {
  const withCategory = db
    .prepare(
      `UPDATE raw_props SET cdf_type = 'string', cdf_category = category
     WHERE session_id = ? AND cdf_type IS NULL AND category IS NOT NULL
       AND component_id IN (
         SELECT component_id FROM raw_components WHERE session_id = ? AND status = 'generated'
       )
       AND name NOT IN (
         SELECT slot_name FROM component_links
         WHERE session_id = raw_props.session_id AND parent_id = raw_props.component_id AND kind = 'model'
       )`,
    )
    .run(sessionId, sessionId);

  const withoutCategory = db
    .prepare(
      `UPDATE raw_props SET cdf_type = 'string', cdf_category = 'content'
     WHERE session_id = ? AND cdf_type IS NULL AND category IS NULL
       AND component_id IN (
         SELECT component_id FROM raw_components WHERE session_id = ? AND status = 'generated'
       )
       AND name NOT IN (
         SELECT slot_name FROM component_links
         WHERE session_id = raw_props.session_id AND parent_id = raw_props.component_id AND kind = 'model'
       )`,
    )
    .run(sessionId, sessionId);

  return Number(withCategory.changes) + Number(withoutCategory.changes);
}

export function storeSlotCycles(
  db: DatabaseSync,
  sessionId: string,
  cycles: Array<SlotCycle & { suggestedBreak?: SlotEdge | null }>,
  options?: { withinTransaction?: boolean },
): void {
  const ownsTransaction = !options?.withinTransaction;
  if (ownsTransaction) db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM slot_cycles WHERE session_id = ?').run(sessionId);
    const insert = db.prepare(
      `INSERT INTO slot_cycles (session_id, cycle_index, path_json, edges_json, suggested_break_json)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (let i = 0; i < cycles.length; i += 1) {
      const cycle = cycles[i];
      insert.run(
        sessionId,
        i,
        JSON.stringify(cycle.path),
        JSON.stringify(cycle.edges),
        cycle.suggestedBreak ? JSON.stringify(cycle.suggestedBreak) : null,
      );
    }
    if (ownsTransaction) db.exec('COMMIT');
  } catch (e) {
    if (ownsTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

export interface SourceEvidenceHandle {
  envelopeId: string;
  digest: string;
  extractionStepId: number;
  coverage: SourceCapture['coverage'];
  readiness: 'ready';
}

export function assertPendingExtractionStep(db: DatabaseSync, input: { sessionId: string; stepId: number }): void {
  const step = db.prepare('SELECT session_id, status, command FROM steps WHERE id = ?').get(input.stepId) as
    | { session_id: string; status: string; command: string }
    | undefined;
  if (!step || step.session_id !== input.sessionId || step.status !== 'pending' || step.command !== 'analyze extract') {
    throw new Error('Extraction step is missing, belongs to another session, or is not pending');
  }
}

export interface ExtractionCompletionWrite {
  sessionId: string;
  stepId: number;
  components: RawComponentDefinition[];
  cycles: Array<SlotCycle & { suggestedBreak?: SlotEdge | null }>;
  outputs: Record<string, string>;
  sourceTypeGraphs?: PreparedSourceTypeGraphs;
  representationCandidates?: ReadonlyMap<string, ReadonlyMap<string, StoredPropCandidates>>;
  propForwards?: readonly PropForward[];
  capturedSource?: SealedCapturedSource;
  capturedSignals?: readonly CapturedSignalStatus[];
}

export function writePreparedExtractionCompletion(
  db: DatabaseSync,
  input: ExtractionCompletionWrite,
  publishSource?: () => void,
): void {
  if (!db.isTransaction) throw new Error('Extraction completion requires an active transaction');
  assertPendingExtractionStep(db, input);
  profileImportSync('extraction.persist.bound-components', () =>
    storeRawComponents(db, input.sessionId, input.components, {
      preserveStatus: true,
      preserveCDF: true,
      withinTransaction: true,
      sourceTypeGraphs: input.sourceTypeGraphs,
      representationCandidates: input.representationCandidates,
      propForwards: input.propForwards,
    }),
  );
  const source = input.capturedSource;
  profileImportSync('extraction.persist.component-signals', () =>
    source
      ? storeCapturedComponentSignals(db, input.sessionId, source, input.capturedSignals ?? [])
      : replaceComponentSignals(db, input.sessionId, []),
  );
  profileImportSync('extraction.persist.cycles', () =>
    storeSlotCycles(db, input.sessionId, input.cycles, { withinTransaction: true }),
  );
  profileImportSync('extraction.persist.file-signals', () => storeExtractionFileSignals(db, input));
  publishSource?.();
  profileImportSync('extraction.persist.complete-step', () =>
    updateStep(db, input.stepId, 'complete', input.outputs, undefined, { withinTransaction: true }),
  );
}

function storeExtractionFileSignals(db: DatabaseSync, input: ExtractionCompletionWrite): void {
  const rows = input.capturedSource
    ? fileSignalRows(capturedImportOutcomes(input.capturedSource), capturedModuleOutcomes(input.capturedSource))
    : [];
  storeFileSignals(db, input.sessionId, rows);
}

export interface StoredSlotCycle extends SlotCycle {
  suggestedBreak: SlotEdge | null;
}

export function loadSlotCycles(db: DatabaseSync, sessionId: string): StoredSlotCycle[] {
  const rows = db
    .prepare(
      'SELECT cycle_index, path_json, edges_json, suggested_break_json FROM slot_cycles WHERE session_id = ? ORDER BY cycle_index',
    )
    .all(sessionId) as Array<{
    cycle_index: number;
    path_json: string;
    edges_json: string;
    suggested_break_json: string | null;
  }>;
  return rows.map((r) => ({
    path: JSON.parse(r.path_json) as string[],
    edges: JSON.parse(r.edges_json) as SlotEdge[],
    suggestedBreak: r.suggested_break_json ? (JSON.parse(r.suggested_break_json) as SlotEdge) : null,
  }));
}

export function clearSlotCycles(db: DatabaseSync, sessionId: string): void {
  db.prepare('DELETE FROM slot_cycles WHERE session_id = ?').run(sessionId);
}

export interface UnknownSlotAllowedComponent {
  componentId: string;
  componentName: string;
  slotName: string;
  allowedComponent: string;
}

export function filterUnknownSlotAllowedComponents(
  db: DatabaseSync,
  sessionId: string,
  references: ComponentReferences,
): UnknownSlotAllowedComponent[] {
  const allowed = new Set([...references.values()].flat());
  const links = (
    db
      .prepare(
        `SELECT l.component_id, p.name AS component_name, l.slot_name, l.child_id, l.child_name
         FROM (${SLOT_LINKS_SQL}) l
         JOIN raw_components p ON p.session_id = l.session_id AND p.component_id = l.component_id
         WHERE l.session_id = ?
         ORDER BY l.component_id, l.slot_name, l.child_name`,
      )
      .all(sessionId) as Array<{
      component_id: string;
      component_name: string;
      slot_name: string;
      child_id: string;
      child_name: string;
    }>
  ).filter((link) => !allowed.has(link.child_id));
  const signals = db
    .prepare(
      `SELECT s.component_id, p.name AS component_name, s.slot_name, s.subject_name AS child_name
       FROM component_signals s
       JOIN raw_components p ON p.session_id = s.session_id AND p.component_id = s.component_id
       WHERE s.session_id = ? AND s.category = 'reference'
       ORDER BY s.component_id, s.slot_name, s.subject_name`,
    )
    .all(sessionId) as Array<{ component_id: string; component_name: string; slot_name: string; child_name: string }>;
  if (links.length === 0 && signals.length === 0) return [];

  const dropped = new Map<string, UnknownSlotAllowedComponent>();
  withTransaction(db, () => {
    const removeLink = db.prepare(
      `DELETE FROM component_links
       WHERE session_id = ? AND parent_id = ? AND kind = 'slot' AND slot_name = ? AND child_id = ?`,
    );
    const writeSlotLink = prepareSlotLinkWrite(db);
    for (const link of links) removeLink.run(sessionId, link.component_id, link.slot_name, link.child_id);
    db.prepare("DELETE FROM component_signals WHERE session_id = ? AND category = 'reference'").run(sessionId);
    for (const row of [...links, ...signals]) {
      const childIds = references.get(row.child_name);
      if (childIds)
        for (const childId of childIds) writeSlotLink(sessionId, row.component_id, row.slot_name, childId, 'host');
      else
        dropped.set(JSON.stringify([row.component_id, row.slot_name, row.child_name]), {
          componentId: row.component_id,
          componentName: row.component_name,
          slotName: row.slot_name,
          allowedComponent: row.child_name,
        });
    }
  });
  return [...dropped.values()];
}

export function copyTokensFromCache(db: DatabaseSync, sourceSessionId: string, targetSessionId: string): void {
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM raw_tokens WHERE session_id = ?').run(targetSessionId);
    db.prepare('DELETE FROM raw_token_groups WHERE session_id = ?').run(targetSessionId);

    db.prepare(
      `INSERT INTO raw_token_groups (session_id, path, description)
       SELECT ?, path, description FROM raw_token_groups WHERE session_id = ?`,
    ).run(targetSessionId, sourceSessionId);

    db.prepare(
      `INSERT INTO raw_tokens (session_id, path, type, value, description)
       SELECT ?, path, type, value, description FROM raw_tokens WHERE session_id = ?`,
    ).run(targetSessionId, sourceSessionId);

    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, targetSessionId);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
