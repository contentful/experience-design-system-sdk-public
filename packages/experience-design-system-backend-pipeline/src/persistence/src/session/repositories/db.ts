import { profileImportSync, startImportProfileSpan } from '../../../../profiling/import-profile.js';
import { loadRawEvidenceRecords, readRawEvidenceFacts, type RawEvidenceRow } from './raw-evidence-records.js';
import { openManagedRawSourceRead } from './managed-raw-source-read.js';
import { RawComponentReadAdmission, type RawComponentReadOptions } from './raw-component-read-admission.js';
export type { RawComponentReadOptions } from './raw-component-read-admission.js';
import { validateSavedSourceClosure } from './source-closure-binding.js';
import { validateSavedFieldReplay } from './field-replay-binding.js';
import { candidateEvidenceDigest, withStoryEvidence } from './extraction-source-completion.js';
import { validateSavedInputOutput } from './input-output-binding.js';
import { createCapturedLocationBinder } from './captured-file-lookup.js';
import { mapSourceObservationLocations } from '../../../../steps/extraction/src/component-facts/map-source-observation-locations.js';
import { hasBoundComponentDeclaration } from '../../../../steps/extraction/src/component-facts/component-declaration-binding.js';
import { bindSavedSourceReferences } from './source-reference-binding.js';
import { readSourceInventory } from '../../../../steps/extraction/source-evidence/discovery-validation.js';
import { readSourceReferences } from '../../../../steps/extraction/src/component-facts/source-reference-validation.js';
import { readComponentFacts, type ComponentFactsRead } from './component-facts-validation.js';
import { readGenerationReviewDraft } from './generation-review-drafts.js';
import { COMPONENTS_TABLE_SQL, deleteComponents, prepareComponentInsert } from './components.js';
import { withTransaction } from './shared/with-transaction.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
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
import { getRawTokenNamePaths, type RawTokenNamePathSource } from './tokens/read.js';
import { type RawPropTokenPathSource } from './tokens/write.js';
import { initializeCapturedSourceStore } from './source-evidence-store/schema.js';
import type { SealedCapturedSource } from './source-evidence-store/reader.js';
import { replaceComponentSignals, storeCapturedComponentSignals } from './component-signals.js';
import { capturedImportOutcomes, fileSignalRows, storeFileSignals } from './file-signals.js';
import { jsonValueIssue } from '@contentful/experience-design-system-types';
import { isSourceCandidatePayload, isAlternateSourcePayload } from './source-evidence-validation.js';
import {
  bindCompilerReadsToCapture,
  bindSourceCandidatesToCapture,
} from '../../../../steps/extraction/src/candidates/bind-source-candidates.js';
import {
  SUPPORTED_SOURCE_FACT_SCHEMA_VERSIONS,
  type ExtractionDiagnostics,
  type SourceCandidate,
  type SourceCandidateSource,
} from '../../../../steps/extraction/src/candidates/types.js';

export { hashComponentShape as computeComponentInputHash } from '../helpers/components/hash-component-shape.js';
export { hashTokenContent as computeTokenInputHash } from '../helpers/tokens/hash-token-content.js';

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
  review_reasons                   TEXT NOT NULL DEFAULT '[]',
  needs_review                     INTEGER NOT NULL DEFAULT 0,
  reject_reason                    TEXT,
  component_description_rationale  TEXT,
  props_rationale                  TEXT,
  slots_rationale                  TEXT,
  PRIMARY KEY (session_id, component_id),
  FOREIGN KEY (session_id, component_id) REFERENCES components(session_id, component_id) ON DELETE CASCADE
);
`;

const RAW_COMPONENTS_COLUMNS =
  'session_id, component_id, name, source, framework, extracted_at, status, cdf_schema, description, extraction_confidence, review_reasons, needs_review, reject_reason, component_description_rationale, props_rationale, slots_rationale';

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
${rawComponentsTableSql('raw_components')}
CREATE TABLE IF NOT EXISTS component_signals (
  session_id    TEXT NOT NULL,
  component_id  TEXT NOT NULL,
  signal_id     TEXT NOT NULL,
  category      TEXT NOT NULL,
  reason        TEXT NOT NULL,
  certainty     TEXT NOT NULL,
  subject_id    TEXT,
  subject_name  TEXT,
  pointer       TEXT NOT NULL,
  resolved_by   TEXT,
  PRIMARY KEY (session_id, component_id, signal_id),
  FOREIGN KEY (session_id, component_id) REFERENCES components(session_id, component_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS raw_component_source_evidence (
  session_id          TEXT NOT NULL,
  component_id        TEXT NOT NULL,
  fact_schema_version INTEGER,
  candidates_json     TEXT,
  alternate_sources_json TEXT,
  component_facts_json TEXT,
  PRIMARY KEY (session_id, component_id),
  FOREIGN KEY (session_id, component_id) REFERENCES raw_components(session_id, component_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS extraction_source_diagnostics (
  session_id  TEXT NOT NULL PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  payload_json TEXT NOT NULL
);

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

CREATE TABLE IF NOT EXISTS raw_slot_allowed_components (
  session_id        TEXT NOT NULL,
  component_id      TEXT NOT NULL,
  slot_name         TEXT NOT NULL,
  position          INTEGER NOT NULL,
  allowed_component TEXT NOT NULL,
  PRIMARY KEY (session_id, component_id, slot_name, position),
  FOREIGN KEY (session_id, component_id, slot_name) REFERENCES raw_slots(session_id, component_id, name) ON DELETE CASCADE
);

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

CREATE TABLE IF NOT EXISTS generation_cache (
  input_hash        TEXT NOT NULL,
  entity_type       TEXT NOT NULL CHECK (entity_type IN ('component', 'token_set', 'token_mapping')),
  entity_id         TEXT NOT NULL,
  source_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  human_edited      INTEGER NOT NULL DEFAULT 0 CHECK (human_edited IN (0, 1)),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (input_hash, entity_type, entity_id)
);

CREATE TABLE IF NOT EXISTS scanned_files (
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path        TEXT NOT NULL,
  PRIMARY KEY (session_id, path)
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

CREATE INDEX IF NOT EXISTS idx_steps_session            ON steps(session_id);
CREATE INDEX IF NOT EXISTS idx_steps_command            ON steps(session_id, command);
CREATE INDEX IF NOT EXISTS idx_raw_components_session   ON raw_components(session_id);
CREATE INDEX IF NOT EXISTS idx_raw_props_session        ON raw_props(session_id, component_id);
CREATE INDEX IF NOT EXISTS idx_raw_slots_session        ON raw_slots(session_id, component_id);
CREATE INDEX IF NOT EXISTS idx_raw_tokens_session       ON raw_tokens(session_id);
CREATE INDEX IF NOT EXISTS idx_raw_token_groups_session ON raw_token_groups(session_id);
CREATE INDEX IF NOT EXISTS idx_generation_cache_entity  ON generation_cache(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_generation_cache_session ON generation_cache(source_session_id);
CREATE INDEX IF NOT EXISTS idx_scanned_files_session    ON scanned_files(session_id);
`;

export function openPipelineDb(dbPath?: string): DatabaseSync {
  const path = dbPath ?? getPipelineDbPath();
  mkdirSync(dirname(path), { recursive: true });
  try {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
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

function applyDbMigrations(db: DatabaseSync): void {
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
  if (!rawCompColNames.has('review_reasons')) {
    db.exec("ALTER TABLE raw_components ADD COLUMN review_reasons TEXT NOT NULL DEFAULT '[]'");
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
        CREATE INDEX IF NOT EXISTS idx_raw_props_session ON raw_props(session_id, component_id);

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

  const hasExtractCache = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='extract_cache'`)
    .all() as Array<{ name: string }>;
  if (hasExtractCache.length === 0) {
    db.exec(`
      CREATE TABLE extract_cache (
        file_path        TEXT NOT NULL,
        file_hash        TEXT NOT NULL,
        cli_version      TEXT NOT NULL,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        components_json  TEXT NOT NULL,
        PRIMARY KEY (file_hash, cli_version)
      );
      CREATE INDEX idx_extract_cache_file ON extract_cache(file_path);
    `);
  }

  const hasSelectCache = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='select_cache'`)
    .all() as Array<{ name: string }>;
  if (hasSelectCache.length === 0) {
    db.exec(`
      CREATE TABLE select_cache (
        component_hash TEXT NOT NULL,
        prompt_hash    TEXT NOT NULL,
        cli_version    TEXT NOT NULL,
        decision       TEXT NOT NULL CHECK (decision IN ('accepted','rejected')),
        reason         TEXT,
        created_at     TEXT NOT NULL,
        updated_at     TEXT NOT NULL,
        PRIMARY KEY (component_hash, prompt_hash, cli_version)
      );
    `);
  }

  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='generation_cache'`)
    .all() as Array<{ name: string }>;
  if (tables.length === 0) {
    db.exec(`
      CREATE TABLE generation_cache (
        input_hash        TEXT NOT NULL,
        entity_type       TEXT NOT NULL CHECK (entity_type IN ('component', 'token_set', 'token_mapping')),
        entity_id         TEXT NOT NULL,
        source_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        human_edited      INTEGER NOT NULL DEFAULT 0 CHECK (human_edited IN (0, 1)),
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        PRIMARY KEY (input_hash, entity_type, entity_id)
      );
      CREATE INDEX idx_generation_cache_entity ON generation_cache(entity_type, entity_id);
      CREATE INDEX idx_generation_cache_session ON generation_cache(source_session_id);
    `);
  }

  const genCacheCols = db.prepare(`PRAGMA table_info(generation_cache)`).all() as Array<{ name: string; pk: number }>;
  const hasPromptHash = genCacheCols.some((c) => c.name === 'prompt_hash');
  const oldPkCols = genCacheCols.filter((c) => c.pk > 0).map((c) => c.name);
  const promptHashInPk = oldPkCols.includes('prompt_hash');
  if (!hasPromptHash) {
    db.exec(`ALTER TABLE generation_cache ADD COLUMN prompt_hash TEXT NOT NULL DEFAULT ''`);
  }
  if (!promptHashInPk) {
    db.exec('BEGIN');
    try {
      db.exec(`
        CREATE TABLE generation_cache__new (
          input_hash        TEXT NOT NULL,
          entity_type       TEXT NOT NULL CHECK (entity_type IN ('component', 'token_set', 'token_mapping')),
          entity_id         TEXT NOT NULL,
          source_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          human_edited      INTEGER NOT NULL DEFAULT 0 CHECK (human_edited IN (0, 1)),
          created_at        TEXT NOT NULL,
          updated_at        TEXT NOT NULL,
          prompt_hash       TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (input_hash, prompt_hash, entity_type, entity_id)
        );
        INSERT INTO generation_cache__new
          (input_hash, entity_type, entity_id, source_session_id, human_edited, created_at, updated_at, prompt_hash)
          SELECT input_hash, entity_type, entity_id, source_session_id, human_edited, created_at, updated_at, prompt_hash
          FROM generation_cache;
        DROP TABLE generation_cache;
        ALTER TABLE generation_cache__new RENAME TO generation_cache;
        CREATE INDEX IF NOT EXISTS idx_generation_cache_entity  ON generation_cache(entity_type, entity_id);
        CREATE INDEX IF NOT EXISTS idx_generation_cache_session ON generation_cache(source_session_id);
      `);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  const genCacheTableSql = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'generation_cache'`)
    .get() as { sql: string } | undefined;
  const hasTokenMappingEntityType = genCacheTableSql?.sql.includes("'token_mapping'") ?? true;
  if (!hasTokenMappingEntityType) {
    db.exec('BEGIN');
    try {
      db.exec(`
        CREATE TABLE generation_cache__new2 (
          input_hash        TEXT NOT NULL,
          entity_type       TEXT NOT NULL CHECK (entity_type IN ('component', 'token_set', 'token_mapping')),
          entity_id         TEXT NOT NULL,
          source_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          human_edited      INTEGER NOT NULL DEFAULT 0 CHECK (human_edited IN (0, 1)),
          created_at        TEXT NOT NULL,
          updated_at        TEXT NOT NULL,
          prompt_hash       TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (input_hash, prompt_hash, entity_type, entity_id)
        );
        INSERT INTO generation_cache__new2
          (input_hash, entity_type, entity_id, source_session_id, human_edited, created_at, updated_at, prompt_hash)
          SELECT input_hash, entity_type, entity_id, source_session_id, human_edited, created_at, updated_at, prompt_hash
          FROM generation_cache;
        DROP TABLE generation_cache;
        ALTER TABLE generation_cache__new2 RENAME TO generation_cache;
        CREATE INDEX IF NOT EXISTS idx_generation_cache_entity  ON generation_cache(entity_type, entity_id);
        CREATE INDEX IF NOT EXISTS idx_generation_cache_session ON generation_cache(source_session_id);
      `);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  const hasCompositionCache = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='composition_cache'`)
    .all() as Array<{ name: string }>;
  if (hasCompositionCache.length === 0) {
    db.exec(`
      CREATE TABLE composition_cache (
        input_hash   TEXT NOT NULL,
        cli_version  TEXT NOT NULL,
        agent_output TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL,
        PRIMARY KEY (input_hash, cli_version)
      );
    `);
  }
}

export interface ApplyToolCallsResult {
  classified: number;
  excluded: number;
  slots: number;
  warnings: string[];
}

export interface ApplyToolCallsOptions {
  /** Component names that may appear in generated slot allowed-components lists. */
  allowedComponentNames?: ReadonlySet<string>;
  validateBeforeCommit?: () => void;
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
  const clearProp = db.prepare(
    `UPDATE raw_props
     SET cdf_type = CASE WHEN type = 'boolean' THEN 'boolean' ELSE 'string' END,
         cdf_category = 'unattached',
         cdf_token_kind = NULL,
         cdf_structure = NULL,
         required = 0,
         rationale = ?
     WHERE session_id = ? AND component_id = ? AND name = ?`,
  );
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
  const deleteAllowedComponents = db.prepare(
    `DELETE FROM raw_slot_allowed_components WHERE session_id = ? AND component_id = ? AND slot_name = ?`,
  );
  const insertAllowedComponent = db.prepare(
    `INSERT OR IGNORE INTO raw_slot_allowed_components (session_id, component_id, slot_name, allowed_component, position)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const updateSlot = db.prepare(
    `UPDATE raw_slots SET required = ?, description = ? WHERE session_id = ? AND component_id = ? AND name = ?`,
  );

  db.exec('BEGIN');
  try {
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
        if (call.cdf_type === 'token') {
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
          if (call.values && call.values.length > 0) {
            deleteAllowedValues.run(sessionId, componentId, call.prop);
            call.values.forEach((v, i) => insertAllowedValue.run(sessionId, componentId, call.prop, String(v), i));
          }
        }
        if (call.default !== undefined) {
          const storedDefault = typeof call.default === 'string' ? call.default : JSON.stringify(call.default);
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
          deleteAllowedComponents.run(sessionId, componentId, call.slot);
          const allowedComponents = options.allowedComponentNames
            ? call.allowed_components.filter((allowedComponent) => options.allowedComponentNames!.has(allowedComponent))
            : call.allowed_components;
          if (options.allowedComponentNames) {
            const dropped = [
              ...new Set(call.allowed_components.filter((ac) => !options.allowedComponentNames!.has(ac))),
            ];
            for (const allowedComponent of dropped) {
              warnings.push(
                `${componentName}: classify_slot '${call.slot}' — dropped unknown allowed component '${allowedComponent}'`,
              );
            }
          }
          allowedComponents.forEach((ac, i) => insertAllowedComponent.run(sessionId, componentId, call.slot, ac, i));
        }
        slots++;
      }
    }

    db.prepare(
      `UPDATE raw_components SET status = 'generated', cdf_schema = NULL, extracted_at = ? WHERE session_id = ? AND component_id = ?`,
    ).run(now, sessionId, componentId);
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    options.validateBeforeCommit?.();
    db.exec('COMMIT');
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
    extractionDiagnostics?: ExtractionDiagnostics;
  },
): void {
  const now = new Date().toISOString();

  const insertComp = db.prepare(
    `INSERT INTO raw_components (session_id, component_id, name, source, framework, extracted_at, extraction_confidence, review_reasons, needs_review)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertIdentity = prepareComponentInsert(db);
  const insertSourceEvidence = db.prepare(
    `INSERT INTO raw_component_source_evidence
       (session_id, component_id, fact_schema_version, candidates_json, alternate_sources_json, component_facts_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertProp = db.prepare(
    `INSERT INTO raw_props
       (session_id, component_id, name, type, required, category, default_value, description, token_reference, position, source_start_line, source_end_line, source_shape)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertAllowedValue = db.prepare(
    `INSERT INTO raw_prop_allowed_values (session_id, component_id, prop_name, position, value)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const insertSlot = db.prepare(
    `INSERT INTO raw_slots (session_id, component_id, name, is_default, description, position)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertAllowedComponent = db.prepare(
    `INSERT INTO raw_slot_allowed_components (session_id, component_id, slot_name, position, allowed_component)
     VALUES (?, ?, ?, ?, ?)`,
  );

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

    for (const comp of components) {
      const componentId = deriveComponentId(comp.name, comp.source);
      insertIdentity(sessionId, componentId);
      insertComp.run(
        sessionId,
        componentId,
        comp.name,
        comp.source,
        comp.framework,
        now,
        comp.extractionConfidence ?? null,
        JSON.stringify(comp.reviewReasons ?? []),
        comp.needsReview ? 1 : 0,
      );

      if (
        comp.factSchemaVersion !== undefined ||
        comp.sourceCandidates !== undefined ||
        comp.sourceCandidateSources !== undefined ||
        comp.componentFacts !== undefined
      ) {
        const sourcePayload = profileImportSync(
          'raw-components.store.serialize-source',
          () => [
            comp.factSchemaVersion ?? null,
            comp.sourceCandidates === undefined ? null : JSON.stringify(comp.sourceCandidates),
            comp.sourceCandidateSources === undefined ? null : JSON.stringify(comp.sourceCandidateSources),
            comp.componentFacts === undefined
              ? null
              : jsonValueIssue(comp.componentFacts)
                ? 'null'
                : JSON.stringify(comp.componentFacts),
          ],
          { component: comp.name },
        );
        profileImportSync(
          'raw-components.store.source-write',
          () => insertSourceEvidence.run(sessionId, componentId, ...sourcePayload),
          { component: comp.name },
        );
      }

      for (let i = 0; i < comp.props.length; i++) {
        const prop = comp.props[i]!;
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
        );
        if (prop.allowedValues) {
          prop.allowedValues.forEach((v, j) => insertAllowedValue.run(sessionId, componentId, prop.name, j, v));
        }
      }

      for (let i = 0; i < comp.slots.length; i++) {
        const slot = comp.slots[i]!;
        insertSlot.run(sessionId, componentId, slot.name, slot.isDefault ? 1 : 0, slot.description ?? null, i);
        if (slot.allowedComponents) {
          slot.allowedComponents.forEach((ac, j) =>
            insertAllowedComponent.run(sessionId, componentId, slot.name, j, ac),
          );
        }
      }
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
    if (options?.extractionDiagnostics !== undefined) {
      db.prepare(
        `INSERT INTO extraction_source_diagnostics (session_id, payload_json) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET payload_json = excluded.payload_json`,
      ).run(sessionId, JSON.stringify(options.extractionDiagnostics));
    }
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    if (ownsTransaction) db.exec('COMMIT');
  } catch (e) {
    if (ownsTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

export type RawComponentWithId = RawComponentDefinition & {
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
      review_reasons: string;
      needs_review: number;
    }>(
      `SELECT component_id, name, source, framework, extraction_confidence, review_reasons, needs_review
     FROM raw_components WHERE ${admission.where} ORDER BY rowid`,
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
    }>(
      `SELECT component_id, name, type, required, category, default_value, description, token_reference, position,
            rationale, source_start_line, source_end_line, source_shape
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
      position: number;
      allowed_component: string;
    }>(
      `SELECT component_id, slot_name, position, allowed_component
     FROM raw_slot_allowed_components WHERE ${admission.where} ORDER BY component_id, slot_name, position`,
    );
    const sourceEvidenceRows =
      options.sourceEvidenceMode === 'records'
        ? loadRawEvidenceRecords(db, admission)
        : rows<RawEvidenceRow>(
            `SELECT component_id, fact_schema_version, candidates_json, alternate_sources_json, component_facts_json
         FROM raw_component_source_evidence WHERE ${admission.where}`,
          );
    admission.check();
    const componentFactsByComponent = new Map<string, ComponentFactsRead>(
      sourceEvidenceRows.map((row) => {
        admission.check();
        return [row.component_id, profileImportSync('raw-components.facts.validate', () => readRawEvidenceFacts(row))];
      }),
    );
    admission.check();
    const managedSource = profileImportSync('raw-components.source-open', () =>
      openManagedRawSourceRead(db, sessionId, undefined, { signal: options.signal }),
    );
    const completedCandidates =
      managedSource.kind === 'native-required'
        ? loadCompletedSourceEvidence(db, sessionId)
        : managedSource.kind === 'unavailable'
          ? { readiness: 'unavailable' as const, reason: managedSource.reason }
          : undefined;
    const sourceEvidenceByComponent = new Map<
      string,
      {
        status: NonNullable<RawComponentDefinition['sourceEvidenceReadStatus']>;
        factSchemaVersion?: number;
        candidates?: SourceCandidate[];
        alternates?: SourceCandidateSource[];
      }
    >();
    try {
      if (managedSource.kind === 'managed') {
        for (const [id, read] of componentFactsByComponent) {
          admission.check();
          if (read.facts && (read.facts.sourceClosure || read.facts.sourceObservations)) {
            componentFactsByComponent.set(id, {
              ...read,
              facts: profileImportSync('raw-components.facts.bind', () => managedSource.source.bindFacts(read.facts!)),
            });
          }
        }
      } else {
        if (
          [...componentFactsByComponent.values()].some(
            (read) => read.facts?.sourceClosure || read.facts?.sourceObservations,
          )
        ) {
          const source = completedCandidates!;
          for (const [id, read] of componentFactsByComponent) {
            admission.check();
            if (read.facts && (read.facts.sourceClosure || read.facts.sourceObservations)) {
              const sourceClosure = read.facts.sourceClosure
                ? validateSavedSourceClosure(read.facts.sourceClosure, source)
                : undefined;
              const observations = read.facts.sourceObservations
                ? mapSourceObservationLocations(
                    read.facts.sourceObservations,
                    createCapturedLocationBinder(source.readiness === 'ready' ? source.envelope.capture.files : []),
                  )
                : undefined;
              componentFactsByComponent.set(id, {
                ...read,
                facts: {
                  ...read.facts,
                  ...(sourceClosure ? { sourceClosure } : {}),
                  ...(observations
                    ? {
                        sourceObservations: {
                          ...observations,
                          ...(observations.fieldSemantics
                            ? {
                                fieldSemantics: validateSavedFieldReplay(
                                  observations.fieldSemantics,
                                  source.readiness === 'ready' ? source.envelope.capture.files : [],
                                ),
                              }
                            : {}),
                          ...(observations.inputOutput
                            ? {
                                inputOutput: validateSavedInputOutput(
                                  observations.inputOutput,
                                  source,
                                  hasBoundComponentDeclaration(observations),
                                ),
                              }
                            : {}),
                          ...(observations.referenceIndex
                            ? {
                                referenceIndex: bindSavedSourceReferences(
                                  observations.referenceIndex,
                                  source.readiness === 'ready' ? source.envelope.capture.files : [],
                                ),
                              }
                            : {}),
                        },
                      }
                    : {}),
                },
              });
            }
          }
        }
      }
      profileImportSync('raw-components.candidates.validate', () => {
        for (const row of sourceEvidenceRows) {
          admission.check();
          if (row.fact_schema_version === null && row.candidates_json === null && row.alternate_sources_json === null) {
            sourceEvidenceByComponent.set(row.component_id, { status: 'unknown-legacy' });
            continue;
          }
          if (
            row.fact_schema_version === null ||
            !SUPPORTED_SOURCE_FACT_SCHEMA_VERSIONS.includes(row.fact_schema_version as 3 | 4)
          ) {
            sourceEvidenceByComponent.set(row.component_id, { status: 'unsupported' });
            continue;
          }
          let parsedManagedCandidate: RawComponentDefinition | undefined;
          const managedExpectedDigest =
            managedSource.kind === 'managed' ? managedSource.source.candidateDigest(row.component_id) : undefined;
          try {
            if (row.candidates_json === null) throw new Error('candidate-payload-missing');
            const candidates = row.records ? row.records.candidates : (JSON.parse(row.candidates_json) as unknown);
            const alternates = row.records
              ? row.records.alternates
              : row.alternate_sources_json === null
                ? []
                : (JSON.parse(row.alternate_sources_json) as unknown);
            const schemaSpan = startImportProfileSpan('raw-components.candidates.schema');
            const validCandidates = isSourceCandidatePayload(candidates);
            const validAlternates = isAlternateSourcePayload(alternates);
            schemaSpan.end(validCandidates && validAlternates ? 'success' : 'error');
            if (!validCandidates || !validAlternates) throw new Error('candidate-payload-invalid');
            const candidateComponent: RawComponentDefinition = {
              name: '',
              source: '',
              framework: 'react',
              props: [],
              slots: [],
              factSchemaVersion: row.fact_schema_version,
              sourceCandidates: candidates,
              sourceCandidateSources: alternates,
            };
            const expectedDigest =
              managedSource.kind === 'managed'
                ? managedExpectedDigest
                : completedCandidates?.readiness === 'ready'
                  ? completedCandidates.envelope.candidateDigests?.[row.component_id]
                  : undefined;
            if (
              expectedDigest &&
              expectedDigest !==
                profileImportSync('raw-components.candidates.digest', () => candidateEvidenceDigest(candidateComponent))
            )
              throw new Error('candidate-source-digest-mismatch');
            const rebound =
              managedSource.kind === 'managed'
                ? candidateComponent
                : bindSourceCandidatesToCapture(
                    [candidateComponent],
                    completedCandidates?.readiness === 'ready' ? completedCandidates.envelope.capture.files : [],
                  )[0]!;
            if (managedSource.kind === 'managed') parsedManagedCandidate = candidateComponent;
            sourceEvidenceByComponent.set(row.component_id, {
              status: 'available',
              factSchemaVersion: row.fact_schema_version,
              candidates: rebound.sourceCandidates,
              alternates: rebound.sourceCandidateSources,
            });
          } catch {
            sourceEvidenceByComponent.set(row.component_id, { status: 'corrupt' });
          }
          if (managedSource.kind === 'managed' && parsedManagedCandidate) {
            const rebound = managedSource.source.bindCandidates(parsedManagedCandidate);
            sourceEvidenceByComponent.set(row.component_id, {
              status: 'available',
              factSchemaVersion: row.fact_schema_version!,
              candidates: rebound.sourceCandidates,
              alternates: rebound.sourceCandidateSources,
            });
          }
        }
      });
      if (managedSource.kind === 'managed') managedSource.source.assertCurrent();
    } finally {
      if (managedSource.kind === 'managed') managedSource.source.close();
    }

    const propsByComponent = indexRowsByKey(props, (p) => p.component_id);
    const allowedValuesByProp = indexRowsByKey(allowedValues, (av) => `${av.component_id}::${av.prop_name}`);
    const slotsByComponent = indexRowsByKey(slots, (s) => s.component_id);
    const allowedComponentsBySlot = indexRowsByKey(allowedComponents, (ac) => `${ac.component_id}::${ac.slot_name}`);

    return profileImportSync('raw-components.assemble', () =>
      components.map((c): RawComponentWithId => {
        admission.check();
        return {
          component_id: c.component_id,
          name: c.name,
          source: c.source,
          framework: c.framework as RawComponentDefinition['framework'],
          extractionConfidence: c.extraction_confidence ?? null,
          reviewReasons: parseReviewReasons(c.review_reasons),
          needsReview: Boolean(c.needs_review),
          componentEvidenceReadStatus: componentFactsByComponent.get(c.component_id)?.status ?? 'unknown-legacy',
          ...(componentFactsByComponent.get(c.component_id)?.status === 'available'
            ? { componentFacts: componentFactsByComponent.get(c.component_id)!.facts! }
            : {}),
          sourceEvidenceReadStatus: sourceEvidenceByComponent.get(c.component_id)?.status ?? 'unknown-legacy',
          ...(sourceEvidenceByComponent.get(c.component_id)?.factSchemaVersion !== undefined
            ? { factSchemaVersion: sourceEvidenceByComponent.get(c.component_id)!.factSchemaVersion! }
            : {}),
          ...(sourceEvidenceByComponent.get(c.component_id)?.status === 'available'
            ? {
                sourceCandidates: sourceEvidenceByComponent.get(c.component_id)!.candidates!,
                sourceCandidateSources: sourceEvidenceByComponent.get(c.component_id)!.alternates!,
              }
            : {}),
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
            if (ac && ac.length > 0) slot.allowedComponents = ac.map((v) => v.allowed_component);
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

export async function loadComponentSourceRefs(db: DatabaseSync, sessionId: string): Promise<ComponentSourceRef[]> {
  const rows = db
    .prepare(
      `SELECT component_id, name, source FROM raw_components WHERE session_id = ? AND status = 'generated' ORDER BY rowid`,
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

  db.exec('BEGIN');
  try {
    for (const slot of emptySlots) {
      const newName = slotCount === 1 ? 'children' : `slot_${slot.position}`;
      rename.run(newName, sessionId, componentId, slot.name, slot.position);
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

export type SavedCDFComponent = { componentId: string; key: string; entry: CDFComponentEntry };

export function storeCDFComponents(db: DatabaseSync, sessionId: string, components: Array<SavedCDFComponent>): void {
  const now = new Date().toISOString();

  const updateComp = db.prepare(
    `UPDATE raw_components SET status = 'generated', description = ? WHERE session_id = ? AND component_id = ?`,
  );
  const insertIdentity = prepareComponentInsert(db);
  const updateProp = db.prepare(
    `UPDATE raw_props SET cdf_type = ?, cdf_category = ?, cdf_token_kind = ?, cdf_structure = ?, required = ? WHERE session_id = ? AND component_id = ? AND name = ?`,
  );
  const deleteAllowedValues = db.prepare(
    `DELETE FROM raw_prop_allowed_values WHERE session_id = ? AND component_id = ? AND prop_name = ?`,
  );
  const insertAllowedValue = db.prepare(
    `INSERT INTO raw_prop_allowed_values (session_id, component_id, prop_name, value, position)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const insertAllowedComponent = db.prepare(
    `INSERT INTO raw_slot_allowed_components (session_id, component_id, slot_name, allowed_component, position)
     VALUES (?, ?, ?, ?, ?)`,
  );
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
  const deleteSlotAllowedComponents = db.prepare(
    `DELETE FROM raw_slot_allowed_components WHERE session_id = ? AND component_id = ?`,
  );
  const readExistingSlotDefaults = db.prepare(
    `SELECT name, is_default FROM raw_slots WHERE session_id = ? AND component_id = ?`,
  );
  const insertSlotOnUpdate = db.prepare(
    `INSERT INTO raw_slots (session_id, component_id, name, is_default, required, description, position)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const readStoredSchema = db.prepare(
    'SELECT cdf_schema FROM raw_components WHERE session_id = ? AND component_id = ?',
  );

  db.exec('BEGIN');
  try {
    for (const { componentId, key, entry } of components) {
      const stored = readStoredSchema.get(sessionId, componentId) as { cdf_schema: string | null } | undefined;

      if (stored) {
        updateComp.run(entry.$description ?? null, sessionId, componentId);
        const draft = readGenerationReviewDraft(stored.cdf_schema);
        if (draft) {
          db.prepare('UPDATE raw_components SET cdf_schema = ? WHERE session_id = ? AND component_id = ?').run(
            JSON.stringify({ ...draft, entry }),
            sessionId,
            componentId,
          );
          continue;
        }

        for (const [propName, prop] of Object.entries(entry.$properties)) {
          updateProp.run(
            prop.$type,
            prop.$category,
            prop['$token.kind'] ?? null,
            serializeCdfStructure(prop),
            prop.$required ? 1 : 0,
            sessionId,
            componentId,
            propName,
          );
          if (prop.$values && prop.$values.length > 0) {
            deleteAllowedValues.run(sessionId, componentId, propName);
            insertStringAllowedValues(componentId, propName, prop.$values);
          }
          if (prop.$type === 'token' && prop.$category === 'design') {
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
        deleteSlotAllowedComponents.run(sessionId, componentId);
        deleteSlots.run(sessionId, componentId);
        let slotPos = 0;
        for (const [slotName, slot] of Object.entries(entry.$slots ?? {})) {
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
          if (slot.$allowedComponents && slot.$allowedComponents.length > 0) {
            slot.$allowedComponents.forEach((ac, i) =>
              insertAllowedComponent.run(sessionId, componentId, slotName, ac, i),
            );
          }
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
          if (slot.$allowedComponents && slot.$allowedComponents.length > 0) {
            slot.$allowedComponents.forEach((ac, i) =>
              insertAllowedComponent.run(sessionId, componentId, slotName, ac, i),
            );
          }
        }
      }
    }

    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const EMPTY_SOURCE_DEFAULTS: ReadonlySet<string> = new Set(['null', 'undefined']);

function isEmptySourceDefault(value: string): boolean {
  return EMPTY_SOURCE_DEFAULTS.has(value.trim());
}

export function loadCDFComponents(
  db: DatabaseSync,
  sessionId: string,
  componentIds?: readonly string[],
): Array<SavedCDFComponent> {
  const only = componentIds ? `AND component_id IN (${componentIds.map(() => '?').join(',')})` : '';
  const ids = componentIds ?? [];
  const components = db
    .prepare(
      `SELECT component_id, name, description, cdf_schema FROM raw_components
       WHERE session_id = ? AND status = 'generated' ${only} ORDER BY rowid`,
    )
    .all(sessionId, ...ids) as Array<{
    component_id: string;
    name: string;
    description: string | null;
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
      `SELECT component_id, slot_name, allowed_component
       FROM raw_slot_allowed_components WHERE session_id = ? ${only} ORDER BY component_id, slot_name, position`,
    )
    .all(sessionId, ...ids) as Array<{
    component_id: string;
    slot_name: string;
    allowed_component: string;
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

  return components.map(({ component_id, name, description, cdf_schema }) => {
    const draft = readGenerationReviewDraft(cdf_schema);
    if (draft) return { componentId: component_id, key: name, entry: draft.entry };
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
      if (ac && ac.length > 0) slotDef.$allowedComponents = ac.map((v) => v.allowed_component);
      $slots[s.name] = slotDef;
    }

    const entry: CDFComponentEntry = { $type: 'component', $properties };
    if (description !== null) entry.$description = description;
    if (Object.keys($slots).length > 0) entry.$slots = $slots;
    return { componentId: component_id, key: name, entry };
  });
}

export type ScopeComponentRow = {
  name: string;
  componentId: string;
  source: string;
  aiDecision: 'accepted' | 'rejected' | null;
  aiReason: string | null;
  needsReview: boolean;
  slots: Array<{ name: string; allowedComponentIds: string[] }>;
};

export function loadScopeComponents(db: DatabaseSync, sessionId: string): ScopeComponentRow[] {
  const rows = db
    .prepare(
      `SELECT name, component_id, source, status, reject_reason, review_reasons, needs_review FROM raw_components
       WHERE session_id = ? AND status IN ('extracted', 'accepted', 'rejected')
       ORDER BY name, component_id`,
    )
    .all(sessionId) as Array<{
    name: string;
    component_id: string;
    source: string;
    status: string;
    reject_reason: string | null;
    review_reasons: string;
    needs_review: number;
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
  const allowedRows = db
    .prepare(
      `SELECT component_id, slot_name, position, allowed_component
       FROM raw_slot_allowed_components WHERE session_id = ? ORDER BY component_id, slot_name, position`,
    )
    .all(sessionId) as Array<{
    component_id: string;
    slot_name: string;
    position: number;
    allowed_component: string;
  }>;

  const slotsByComponent = indexRowsByKey(slotRows, (s) => s.component_id);
  const allowedBySlot = indexRowsByKey(allowedRows, (a) => `${a.component_id}::${a.slot_name}`);
  const idsByName = indexRowsByKey(rows, (r) => r.name);

  return rows.map((r) => {
    const reviewReasons = parseReviewReasons(r.review_reasons);
    const nonAuthorableReason = reviewReasons.find((reason) => reason.startsWith('non-authorable:'));

    return {
      name: r.name,
      componentId: r.component_id,
      source: r.source,
      aiDecision: r.status === 'accepted' ? 'accepted' : r.status === 'rejected' ? 'rejected' : null,
      aiReason: r.reject_reason ?? nonAuthorableReason?.slice('non-authorable:'.length) ?? null,
      needsReview: Boolean(r.needs_review),
      slots: (slotsByComponent.get(r.component_id) ?? []).map((s) => ({
        name: s.name,
        allowedComponentIds: (allowedBySlot.get(`${r.component_id}::${s.name}`) ?? []).flatMap((a) =>
          (idsByName.get(a.allowed_component) ?? []).map((row) => row.component_id),
        ),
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

    const localComponent = db
      .prepare(`SELECT component_id FROM raw_components WHERE session_id = ? AND name = ?`)
      .get(sessionId, item.id ?? item.name) as { component_id: string } | undefined;

    if (!localComponent) continue;

    const contentProps = new Set(item.contentProperties);
    const designProps = new Set(item.designProperties);

    for (const [propName, propSummary] of Object.entries(item.fullProperties)) {
      const cdfType = mapContentfulTypeToCdfType(propSummary.type);
      const cdfCategory = resolveCdfCategory(propSummary.category, propName, contentProps, designProps);
      const result = updateStmt.run(cdfType, cdfCategory, sessionId, localComponent.component_id, propName);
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

    const localComponent = db
      .prepare(`SELECT component_id FROM raw_components WHERE session_id = ? AND name = ?`)
      .get(sessionId, current.id ?? current.name) as { component_id: string } | undefined;

    if (!localComponent) continue;

    const contentProps = new Set(current.contentProperties);
    const designProps = new Set(current.designProperties);

    for (const [propName, propSummary] of Object.entries(current.fullProperties)) {
      if (propSummary.default !== undefined && propSummary.default !== null) {
        const defaultStr =
          typeof propSummary.default === 'string' ? propSummary.default : JSON.stringify(propSummary.default);
        const result = updateDefaultStmt.run(defaultStr, sessionId, localComponent.component_id, propName);
        totalSeeded += Number(result.changes);
      }

      const cdfType = mapContentfulTypeToCdfType(propSummary.type);
      const cdfCategory = resolveCdfCategory(propSummary.category, propName, contentProps, designProps);
      const result = updateCDFStmt.run(cdfType, cdfCategory, sessionId, localComponent.component_id, propName);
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
       )`,
    )
    .run(sessionId, sessionId);

  const withoutCategory = db
    .prepare(
      `UPDATE raw_props SET cdf_type = 'string', cdf_category = 'content'
     WHERE session_id = ? AND cdf_type IS NULL AND category IS NULL
       AND component_id IN (
         SELECT component_id FROM raw_components WHERE session_id = ? AND status = 'generated'
       )`,
    )
    .run(sessionId, sessionId);

  return Number(withCategory.changes) + Number(withoutCategory.changes);
}

export type CacheEntityType = 'component' | 'token_set' | 'token_mapping';

export interface CacheEntry {
  inputHash: string;
  entityType: CacheEntityType;
  entityId: string;
  sourceSessionId: string;
  humanEdited: boolean;
  promptHash: string;
  createdAt: string;
  updatedAt: string;
}

export function computeMapTokensInputHash(
  db: DatabaseSync,
  sessionId: string,
  componentSourceRefs: readonly ComponentSourceRef[] = [],
): string {
  const props = db
    .prepare(
      `SELECT rc.name AS component_name, rp.name AS prop_name, rp.cdf_token_kind, rp.default_value
       FROM raw_props rp
       JOIN raw_components rc ON rc.session_id = rp.session_id AND rc.component_id = rp.component_id
       WHERE rp.session_id = ? AND rp.cdf_type = 'token' AND rp.cdf_category = 'design'
       ORDER BY rc.name, rp.name`,
    )
    .all(sessionId) as Array<{
    component_name: string;
    prop_name: string;
    cdf_token_kind: string | null;
    default_value: string | null;
  }>;

  const tokens = db
    .prepare(`SELECT path, type FROM raw_tokens WHERE session_id = ? ORDER BY path`)
    .all(sessionId) as Array<{ path: string; type: string }>;

  const defaultMappings = db
    .prepare('SELECT raw_name, path, source FROM raw_token_name_paths WHERE session_id = ? ORDER BY raw_name')
    .all(sessionId) as Array<{
    raw_name: string;
    path: string;
    source: RawTokenNamePathSource;
  }>;

  const payload = {
    props: props.map((p) => ({
      component: p.component_name,
      prop: p.prop_name,
      tokenKind: p.cdf_token_kind,
      rawDefault: p.default_value,
    })),
    tokens,
    defaultMappings,
    // The agent's evidence, not just its inputs: a comment or allowlist edit
    // in a source file (or a sibling it reads) changes the correct answer
    // without touching props or tokens, so it must invalidate the cache too.
    sourceRefs: [...componentSourceRefs]
      .sort((a, b) => a.component.localeCompare(b.component))
      .map((ref) => ({
        component: ref.component,
        content: ref.content,
        siblingFiles: (ref.siblingFiles ?? [])
          .map((s) => ({ path: s.path, content: s.content }))
          .sort((a, b) => a.path.localeCompare(b.path)),
        usesNotShown: [...(ref.usesNotShown ?? [])].sort(),
      })),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function lookupCache(
  db: DatabaseSync,
  inputHash: string,
  entityType: CacheEntityType,
  entityId: string,
  promptHash: string = '',
): CacheEntry | null {
  const row = db
    .prepare(
      `SELECT input_hash, entity_type, entity_id, source_session_id, human_edited, created_at, updated_at, prompt_hash
       FROM generation_cache
       WHERE input_hash = ? AND entity_type = ? AND entity_id = ? AND prompt_hash = ?`,
    )
    .get(inputHash, entityType, entityId, promptHash) as
    | {
        input_hash: string;
        entity_type: string;
        entity_id: string;
        source_session_id: string;
        human_edited: number;
        created_at: string;
        updated_at: string;
        prompt_hash: string;
      }
    | undefined;
  if (!row) return null;
  return {
    inputHash: row.input_hash,
    entityType: row.entity_type as CacheEntityType,
    entityId: row.entity_id,
    sourceSessionId: row.source_session_id,
    humanEdited: row.human_edited === 1,
    promptHash: row.prompt_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function lookupCacheByEntity(
  db: DatabaseSync,
  entityType: CacheEntityType,
  entityId: string,
): CacheEntry | null {
  const row = db
    .prepare(
      `SELECT input_hash, entity_type, entity_id, source_session_id, human_edited, created_at, updated_at, prompt_hash
       FROM generation_cache
       WHERE entity_type = ? AND entity_id = ?
       ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(entityType, entityId) as
    | {
        input_hash: string;
        entity_type: string;
        entity_id: string;
        source_session_id: string;
        human_edited: number;
        created_at: string;
        updated_at: string;
        prompt_hash: string;
      }
    | undefined;
  if (!row) return null;
  return {
    inputHash: row.input_hash,
    entityType: row.entity_type as CacheEntityType,
    entityId: row.entity_id,
    sourceSessionId: row.source_session_id,
    humanEdited: row.human_edited === 1,
    promptHash: row.prompt_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function storeCache(
  db: DatabaseSync,
  inputHash: string,
  entityType: CacheEntityType,
  entityId: string,
  sourceSessionId: string,
  humanEdited: boolean,
  promptHash: string = '',
): void {
  storeCaches(db, [{ inputHash, entityType, entityId, sourceSessionId, humanEdited, promptHash }]);
}

export function storeCaches(
  db: DatabaseSync,
  entries: Array<{
    inputHash: string;
    entityType: CacheEntityType;
    entityId: string;
    sourceSessionId: string;
    humanEdited: boolean;
    promptHash?: string;
  }>,
): void {
  if (entries.length === 0) return;
  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO generation_cache (input_hash, entity_type, entity_id, source_session_id, human_edited, created_at, updated_at, prompt_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(input_hash, prompt_hash, entity_type, entity_id) DO UPDATE SET
       source_session_id = excluded.source_session_id,
       human_edited = CASE WHEN generation_cache.human_edited = 1 THEN 1 ELSE excluded.human_edited END,
       updated_at = excluded.updated_at`,
  );
  db.exec('BEGIN');
  try {
    for (const entry of entries) {
      insert.run(
        entry.inputHash,
        entry.entityType,
        entry.entityId,
        entry.sourceSessionId,
        entry.humanEdited ? 1 : 0,
        now,
        now,
        entry.promptHash ?? '',
      );
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function storeScannedFiles(
  db: DatabaseSync,
  sessionId: string,
  filePaths: string[],
  options?: { withinTransaction?: boolean },
): void {
  const ownsTransaction = !options?.withinTransaction;
  if (ownsTransaction) db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM scanned_files WHERE session_id = ?').run(sessionId);
    const insert = db.prepare('INSERT INTO scanned_files (session_id, path) VALUES (?, ?)');
    for (const path of filePaths) {
      insert.run(sessionId, path);
    }
    if (ownsTransaction) db.exec('COMMIT');
  } catch (e) {
    if (ownsTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

export function loadScannedFiles(db: DatabaseSync, sessionId: string): string[] {
  const rows = db.prepare('SELECT path FROM scanned_files WHERE session_id = ? ORDER BY path').all(sessionId) as Array<{
    path: string;
  }>;
  return rows.map((r) => r.path);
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

export interface SessionSourceEnvelope {
  schemaVersion: 1;
  envelopeId: string;
  digest: string;
  sessionId: string;
  extractionStepId: number;
  revision: 'source-evidence-v1';
  candidateDigests?: Record<string, string>;
  readiness: 'ready';
  extractionByteBinding: SourceCapture['extractionByteBinding'];
  capture: SourceCapture;
  observations: NonNullable<import('@contentful/experience-design-system-types').SharedSource['observations']>;
}

export interface SourceEvidenceHandle {
  envelopeId: string;
  digest: string;
  extractionStepId: number;
  coverage: SourceCapture['coverage'];
  readiness: 'ready';
}

export type CompletedSourceEvidence =
  | { readiness: 'ready'; handle: SourceEvidenceHandle; envelope: SessionSourceEnvelope }
  | { readiness: 'unavailable'; reason: string };

function sourceEnvelopeDigest(payload: Omit<SessionSourceEnvelope, 'digest'>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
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
  scannedFiles: string[];
  extractionDiagnostics?: ExtractionDiagnostics;
  outputs: Record<string, string>;
  capturedSource?: SealedCapturedSource;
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
      extractionDiagnostics: input.extractionDiagnostics,
    }),
  );
  const source = input.capturedSource;
  profileImportSync('extraction.persist.component-signals', () =>
    source
      ? storeCapturedComponentSignals(db, input.sessionId, source)
      : replaceComponentSignals(db, input.sessionId, []),
  );
  profileImportSync('extraction.persist.cycles', () =>
    storeSlotCycles(db, input.sessionId, input.cycles, { withinTransaction: true }),
  );
  profileImportSync('extraction.persist.scanned-files', () =>
    storeScannedFiles(db, input.sessionId, input.scannedFiles, { withinTransaction: true }),
  );
  profileImportSync('extraction.persist.file-signals', () => storeExtractionFileSignals(db, input));
  publishSource?.();
  profileImportSync('extraction.persist.complete-step', () =>
    updateStep(db, input.stepId, 'complete', input.outputs, undefined, { withinTransaction: true }),
  );
}

function storeExtractionFileSignals(db: DatabaseSync, input: ExtractionCompletionWrite): void {
  const rows = input.capturedSource
    ? fileSignalRows(capturedImportOutcomes(input.capturedSource), input.extractionDiagnostics?.modules ?? [])
    : [];
  storeFileSignals(db, input.sessionId, rows);
}

export function completeExtractionWithSourceEvidence(
  db: DatabaseSync,
  input: {
    sessionId: string;
    stepId: number;
    components: RawComponentDefinition[];
    cycles: Array<SlotCycle & { suggestedBreak?: SlotEdge | null }>;
    scannedFiles: string[];
    capture: SourceCapture;
    observations: NonNullable<import('@contentful/experience-design-system-types').SharedSource['observations']>;
    extractionDiagnostics?: ExtractionDiagnostics;
  },
): SourceEvidenceHandle {
  assertPendingExtractionStep(db, input);
  const unavailableComponentFacts = new Map<number, RawComponentDefinition['componentFacts']>();
  const bindingComponents = input.components.map((component, index) => {
    const read = readComponentFacts(component.componentFacts);
    if (read.status === 'available') return { ...component, componentFacts: read.facts! };
    if (component.componentFacts === undefined) return component;
    unavailableComponentFacts.set(index, component.componentFacts);
    const { componentFacts: _facts, ...raw } = component;
    return raw;
  });
  const envelopeId = `source-${randomUUID()}`;
  if (input.capture.inventory && readSourceInventory(input.capture.inventory).status !== 'available')
    throw new Error('Invalid completed source inventory');
  const referenceIndexes = input.components.flatMap((component) => {
    const index = component.componentFacts?.sourceObservations?.referenceIndex;
    if (!index) return [];
    if (
      readSourceReferences(index).status !== 'available' ||
      index.componentDeclarationId !== component.componentFacts?.sourceObservations?.componentDeclarationId
    )
      throw new Error('Invalid completed source reference index');
    return [bindSavedSourceReferences(index, input.capture.files)];
  });
  const createdAt = new Date().toISOString();
  const payload: Omit<SessionSourceEnvelope, 'digest'> = {
    schemaVersion: 1,
    envelopeId,
    sessionId: input.sessionId,
    extractionStepId: input.stepId,
    revision: 'source-evidence-v1',
    candidateDigests: Object.fromEntries(
      bindSourceCandidatesToCapture(bindingComponents, input.capture.files).map((component) => [
        deriveComponentId(component.name, component.source),
        candidateEvidenceDigest(component),
      ]),
    ),
    readiness: 'ready',
    extractionByteBinding: input.capture.extractionByteBinding,
    capture: input.capture,
    observations: withStoryEvidence(
      { ...input.observations, ...(referenceIndexes.length ? { referenceIndexes } : {}) },
      input.components,
    ),
  };
  const digest = sourceEnvelopeDigest(payload);
  const envelope: SessionSourceEnvelope = { ...payload, digest };
  const outputs = {
    sessionId: input.sessionId,
    compositionEvidence: JSON.stringify(input.observations.accepted),
    sourceEnvelopeId: envelope.envelopeId,
    sourceEnvelopeDigest: envelope.digest,
    sourceExtractionStepId: String(input.stepId),
  };
  const boundComponents = bindSourceCandidatesToCapture(bindingComponents, input.capture.files, {
    captureId: envelope.capture.captureId,
    captureDigest: envelope.capture.digest,
    envelopeId: envelope.envelopeId,
    envelopeDigest: envelope.digest,
    sessionId: envelope.sessionId,
    extractionStepId: envelope.extractionStepId,
  }).map((component, index) =>
    unavailableComponentFacts.has(index)
      ? { ...component, componentFacts: unavailableComponentFacts.get(index) }
      : component,
  );

  db.exec('BEGIN');
  try {
    writePreparedExtractionCompletion(
      db,
      {
        ...input,
        components: boundComponents,
        extractionDiagnostics: bindCompilerReadsToCapture(input.extractionDiagnostics, input.capture.files),
        outputs,
      },
      () => {
        db.prepare(
          `INSERT INTO session_source_envelopes (envelope_id, session_id, step_id, digest, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(envelope.envelopeId, input.sessionId, input.stepId, envelope.digest, JSON.stringify(envelope), createdAt);
      },
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return {
    envelopeId: envelope.envelopeId,
    digest: envelope.digest,
    extractionStepId: input.stepId,
    coverage: envelope.capture.coverage,
    readiness: 'ready',
  };
}

export function loadCompletedSourceEvidence(
  db: DatabaseSync,
  sessionId: string,
  expected?: Pick<SourceEvidenceHandle, 'envelopeId' | 'digest' | 'extractionStepId'>,
): CompletedSourceEvidence {
  const step = expected
    ? (db
        .prepare(
          `SELECT id, status, outputs FROM steps WHERE id = ? AND session_id = ? AND command = 'analyze extract'`,
        )
        .get(expected.extractionStepId, sessionId) as { id: number; status: string; outputs: string } | undefined)
    : (db
        .prepare(
          `SELECT id, status, outputs FROM steps WHERE session_id = ? AND command = 'analyze extract'
           ORDER BY id DESC LIMIT 1`,
        )
        .get(sessionId) as { id: number; status: string; outputs: string } | undefined);
  if (!step || step.status !== 'complete')
    return { readiness: 'unavailable', reason: 'completed-extraction-step-unavailable' };
  let outputs: Record<string, string>;
  try {
    outputs = JSON.parse(step.outputs) as Record<string, string>;
  } catch {
    return { readiness: 'unavailable', reason: 'completed-step-outputs-corrupt' };
  }
  if (
    outputs.sourceExtractionStepId !== String(step.id) ||
    !outputs.sourceEnvelopeId ||
    !outputs.sourceEnvelopeDigest ||
    (expected && (outputs.sourceEnvelopeId !== expected.envelopeId || outputs.sourceEnvelopeDigest !== expected.digest))
  ) {
    return { readiness: 'unavailable', reason: 'completed-step-source-identity-mismatch' };
  }
  const row = db
    .prepare(
      `SELECT envelope_id, session_id, step_id, digest, payload_json FROM session_source_envelopes WHERE envelope_id = ?`,
    )
    .get(outputs.sourceEnvelopeId) as
    | { envelope_id: string; session_id: string; step_id: number; digest: string; payload_json: string }
    | undefined;
  if (
    !row ||
    row.session_id !== sessionId ||
    row.step_id !== step.id ||
    row.envelope_id !== outputs.sourceEnvelopeId ||
    row.digest !== outputs.sourceEnvelopeDigest
  ) {
    return { readiness: 'unavailable', reason: 'saved-source-envelope-unavailable' };
  }
  try {
    const envelope = JSON.parse(row.payload_json) as SessionSourceEnvelope;
    const { digest, ...payload } = envelope;
    if (
      envelope.schemaVersion !== 1 ||
      envelope.sessionId !== sessionId ||
      envelope.extractionStepId !== step.id ||
      envelope.envelopeId !== row.envelope_id ||
      digest !== row.digest ||
      (envelope.capture.inventory !== undefined &&
        readSourceInventory(envelope.capture.inventory).status !== 'available') ||
      (envelope.observations.referenceIndexes !== undefined &&
        (!Array.isArray(envelope.observations.referenceIndexes) ||
          envelope.observations.referenceIndexes.some(
            (index) => readSourceReferences(index).status !== 'available',
          ))) ||
      (envelope.observations.storyEvidence !== undefined && !Array.isArray(envelope.observations.storyEvidence)) ||
      (envelope.observations.composition !== undefined &&
        (!Array.isArray(envelope.observations.composition.claims) ||
          !Array.isArray(envelope.observations.composition.conflicts))) ||
      digest !== sourceEnvelopeDigest(payload)
    ) {
      return { readiness: 'unavailable', reason: 'saved-source-envelope-corrupt' };
    }
    return {
      readiness: 'ready',
      envelope,
      handle: {
        envelopeId: envelope.envelopeId,
        digest: envelope.digest,
        extractionStepId: envelope.extractionStepId,
        coverage: envelope.capture.coverage,
        readiness: 'ready',
      },
    };
  } catch {
    return { readiness: 'unavailable', reason: 'saved-source-envelope-corrupt' };
  }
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

export function markCacheHumanEdited(db: DatabaseSync, entityType: 'component' | 'token_set', entityId: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE generation_cache SET human_edited = 1, updated_at = ? WHERE entity_type = ? AND entity_id = ?`,
  ).run(now, entityType, entityId);
}

export interface UnknownSlotAllowedComponent {
  componentId: string;
  componentName: string;
  slotName: string;
  allowedComponent: string;
}

export function findUnknownSlotAllowedComponents(
  db: DatabaseSync,
  sessionId: string,
  allowedComponentNames: ReadonlySet<string>,
  componentId?: string,
): UnknownSlotAllowedComponent[] {
  const rows = db
    .prepare(
      `SELECT a.component_id, c.name AS component_name, a.slot_name, a.allowed_component
       FROM raw_slot_allowed_components a
       JOIN raw_components c ON c.session_id = a.session_id AND c.component_id = a.component_id
       WHERE a.session_id = ? AND (? IS NULL OR a.component_id = ?)
       ORDER BY a.component_id, a.slot_name, a.position`,
    )
    .all(sessionId, componentId ?? null, componentId ?? null) as Array<{
    component_id: string;
    component_name: string;
    slot_name: string;
    allowed_component: string;
  }>;

  return rows
    .filter((row) => !allowedComponentNames.has(row.allowed_component))
    .map((row) => ({
      componentId: row.component_id,
      componentName: row.component_name,
      slotName: row.slot_name,
      allowedComponent: row.allowed_component,
    }));
}

/** Remove slot references that cannot resolve in the current manifest or target space. */
export function filterUnknownSlotAllowedComponents(
  db: DatabaseSync,
  sessionId: string,
  allowedComponentNames: ReadonlySet<string>,
): UnknownSlotAllowedComponent[] {
  const unknown = findUnknownSlotAllowedComponents(db, sessionId, allowedComponentNames);
  if (unknown.length === 0) return unknown;

  db.exec('BEGIN');
  try {
    const remove = db.prepare(
      `DELETE FROM raw_slot_allowed_components
       WHERE session_id = ? AND component_id = ? AND slot_name = ? AND allowed_component = ?`,
    );
    for (const row of unknown) {
      remove.run(sessionId, row.componentId, row.slotName, row.allowedComponent);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return unknown;
}

export interface CopyComponentFromCacheOptions {
  allowedComponentNames?: ReadonlySet<string>;
}

export function copyComponentFromCache(
  db: DatabaseSync,
  sourceSessionId: string,
  targetSessionId: string,
  componentId: string,
  manageTransaction = true,
  options: CopyComponentFromCacheOptions = {},
): void {
  const now = new Date().toISOString();
  if (manageTransaction) db.exec('BEGIN');
  try {
    const srcComp = db
      .prepare(
        `SELECT description, status, component_description_rationale, props_rationale, slots_rationale
         FROM raw_components WHERE session_id = ? AND component_id = ?`,
      )
      .get(sourceSessionId, componentId) as
      | {
          description: string | null;
          status: string;
          component_description_rationale: string | null;
          props_rationale: string | null;
          slots_rationale: string | null;
        }
      | undefined;

    if (srcComp) {
      db.prepare(
        `UPDATE raw_components
         SET description = ?, status = ?, cdf_schema = NULL, component_description_rationale = ?, props_rationale = ?, slots_rationale = ?, extracted_at = ?
         WHERE session_id = ? AND component_id = ?`,
      ).run(
        srcComp.description,
        srcComp.status,
        srcComp.component_description_rationale,
        srcComp.props_rationale,
        srcComp.slots_rationale,
        now,
        targetSessionId,
        componentId,
      );
    }

    const srcProps = db
      .prepare(
        `SELECT name, cdf_type, cdf_category, cdf_token_kind, cdf_structure, required, description, default_value, rationale
         FROM raw_props WHERE session_id = ? AND component_id = ?`,
      )
      .all(sourceSessionId, componentId) as Array<{
      name: string;
      cdf_type: string | null;
      cdf_category: string | null;
      cdf_token_kind: string | null;
      cdf_structure: string | null;
      required: number;
      description: string | null;
      default_value: string | null;
      rationale: string | null;
    }>;

    for (const p of srcProps) {
      db.prepare(
        `UPDATE raw_props SET cdf_type = ?, cdf_category = ?, cdf_token_kind = ?, cdf_structure = ?, required = ?, description = ?, default_value = ?, rationale = ?
         WHERE session_id = ? AND component_id = ? AND name = ?`,
      ).run(
        p.cdf_type,
        p.cdf_category,
        p.cdf_token_kind,
        p.cdf_structure,
        p.required,
        p.description,
        p.default_value,
        p.rationale,
        targetSessionId,
        componentId,
        p.name,
      );
    }

    db.prepare(`DELETE FROM raw_prop_allowed_values WHERE session_id = ? AND component_id = ?`).run(
      targetSessionId,
      componentId,
    );
    const srcAV = db
      .prepare(
        `SELECT prop_name, position, value FROM raw_prop_allowed_values WHERE session_id = ? AND component_id = ?`,
      )
      .all(sourceSessionId, componentId) as Array<{
      prop_name: string;
      position: number;
      value: string;
    }>;
    const insertAV = db.prepare(
      `INSERT INTO raw_prop_allowed_values (session_id, component_id, prop_name, position, value) VALUES (?, ?, ?, ?, ?)`,
    );
    for (const av of srcAV) {
      insertAV.run(targetSessionId, componentId, av.prop_name, av.position, av.value);
    }

    const srcSlots = db
      .prepare(`SELECT name, required, description, rationale FROM raw_slots WHERE session_id = ? AND component_id = ?`)
      .all(sourceSessionId, componentId) as Array<{
      name: string;
      required: number;
      description: string | null;
      rationale: string | null;
    }>;
    for (const s of srcSlots) {
      db.prepare(
        `UPDATE raw_slots SET required = ?, description = ?, rationale = ? WHERE session_id = ? AND component_id = ? AND name = ?`,
      ).run(s.required, s.description, s.rationale, targetSessionId, componentId, s.name);
    }

    db.prepare(`DELETE FROM raw_slot_allowed_components WHERE session_id = ? AND component_id = ?`).run(
      targetSessionId,
      componentId,
    );
    const srcSAC = db
      .prepare(
        `SELECT slot_name, position, allowed_component FROM raw_slot_allowed_components WHERE session_id = ? AND component_id = ?`,
      )
      .all(sourceSessionId, componentId) as Array<{
      slot_name: string;
      position: number;
      allowed_component: string;
    }>;
    const insertSAC = db.prepare(
      `INSERT INTO raw_slot_allowed_components (session_id, component_id, slot_name, allowed_component, position) VALUES (?, ?, ?, ?, ?)`,
    );
    const allowedSAC = options.allowedComponentNames
      ? srcSAC.filter((sac) => options.allowedComponentNames!.has(sac.allowed_component))
      : srcSAC;
    for (const sac of allowedSAC) {
      insertSAC.run(targetSessionId, componentId, sac.slot_name, sac.allowed_component, sac.position);
    }

    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, targetSessionId);
    if (manageTransaction) db.exec('COMMIT');
  } catch (e) {
    if (manageTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

export function copyComponentsFromCache(
  db: DatabaseSync,
  entries: Array<{
    sourceSessionId: string;
    targetSessionId: string;
    componentId: string;
  }>,
  options: CopyComponentFromCacheOptions = {},
): void {
  if (entries.length === 0) return;
  db.exec('BEGIN');
  try {
    for (const entry of entries) {
      copyComponentFromCache(db, entry.sourceSessionId, entry.targetSessionId, entry.componentId, false, options);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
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

export function copyMapTokensFromCache(db: DatabaseSync, sourceSessionId: string, targetSessionId: string): number {
  const now = new Date().toISOString();
  let copiedCount = 0;
  db.exec('BEGIN');
  try {
    const sourceRows = db
      .prepare(
        `SELECT rc.name AS component_name, rptp.prop_name, rptp.source, rptp.position, rptp.path
         FROM raw_prop_token_paths rptp
         JOIN raw_components rc ON rc.session_id = rptp.session_id AND rc.component_id = rptp.component_id
         WHERE rptp.session_id = ?
         ORDER BY rc.name, rptp.prop_name, rptp.position`,
      )
      .all(sourceSessionId) as Array<{
      component_name: string;
      prop_name: string;
      source: RawPropTokenPathSource;
      position: number;
      path: string;
    }>;

    const targetComponents = db
      .prepare(`SELECT component_id, name FROM raw_components WHERE session_id = ?`)
      .all(targetSessionId) as Array<{ component_id: string; name: string }>;
    const targetIdByName = new Map(targetComponents.map((c) => [c.name, c.component_id]));

    const targetProps = new Set(
      (
        db.prepare(`SELECT component_id, name FROM raw_props WHERE session_id = ?`).all(targetSessionId) as Array<{
          component_id: string;
          name: string;
        }>
      ).map((p) => `${p.component_id}::${p.name}`),
    );

    const insertPath = db.prepare(
      `INSERT INTO raw_prop_token_paths (session_id, component_id, prop_name, source, position, path)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const clearedProps = new Set<string>();
    const copiedProps = new Set<string>();
    for (const row of sourceRows) {
      const targetComponentId = targetIdByName.get(row.component_name);
      if (!targetComponentId) continue;
      if (!targetProps.has(`${targetComponentId}::${row.prop_name}`)) continue;

      const propKey = `${targetComponentId}::${row.prop_name}`;
      if (!clearedProps.has(propKey)) {
        clearedProps.add(propKey);
        db.prepare(`DELETE FROM raw_prop_token_paths WHERE session_id = ? AND component_id = ? AND prop_name = ?`).run(
          targetSessionId,
          targetComponentId,
          row.prop_name,
        );
      }
      insertPath.run(targetSessionId, targetComponentId, row.prop_name, row.source, row.position, row.path);
      copiedProps.add(propKey);
    }
    copiedCount = copiedProps.size;

    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, targetSessionId);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return copiedCount;
}

let _cliCacheVersionCache: string | null = null;

export async function getCliCacheVersion(): Promise<string> {
  if (_cliCacheVersionCache) return _cliCacheVersionCache;
  try {
    const { hashContent } = await import('../helpers/cache-keys.js');
    const { resolveSkillPath } = await import('../../../../agents/index.js');
    const skills: Array<'components' | 'tokens' | 'select'> = ['components', 'tokens', 'select'];
    const parts: string[] = [];
    for (const s of skills) {
      try {
        const p = resolveSkillPath(s);
        parts.push(readFileSync(p, 'utf8'));
      } catch {
        parts.push(`<missing:${s}>`);
      }
    }
    _cliCacheVersionCache = hashContent(parts.join('\n---\n'));
    return _cliCacheVersionCache;
  } catch {
    _cliCacheVersionCache = 'fallback';
    return _cliCacheVersionCache;
  }
}

/**
 * Content-addressed cache for the composition resolver's raw agent output
 * (authored parser source or emitted-edge JSONL). Keyed by a hash of the
 * candidate files + producer identity (`composition-cache-key.ts`), scoped by
 * `cli_version` so a prompt/skill change invalidates stale entries. Replaces
 * the former on-disk `~/.contentful/.../composition-cache` store so all CLI
 * caches live in the one pipeline DB.
 */
export function storeCompositionCache(
  db: DatabaseSync,
  inputHash: string,
  cliVersion: string,
  agentOutput: string,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO composition_cache (input_hash, cli_version, agent_output, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(input_hash, cli_version) DO UPDATE SET
       agent_output = excluded.agent_output,
       updated_at = excluded.updated_at`,
  ).run(inputHash, cliVersion, agentOutput, now, now);
}

export function lookupCompositionCache(db: DatabaseSync, inputHash: string, cliVersion: string): string | null {
  const row = db
    .prepare(`SELECT agent_output FROM composition_cache WHERE input_hash = ? AND cli_version = ?`)
    .get(inputHash, cliVersion) as { agent_output: string } | undefined;
  return row ? row.agent_output : null;
}

export type SelectDecision = 'accepted' | 'rejected';

export interface SelectCacheEntry {
  componentHash: string;
  promptHash: string;
  cliVersion: string;
  decision: SelectDecision;
  reason: string | null;
  createdAt: string;
  updatedAt: string;
}

export function storeSelectCache(
  db: DatabaseSync,
  componentHash: string,
  promptHash: string,
  cliVersion: string,
  decision: SelectDecision,
  reason: string | null,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO select_cache (component_hash, prompt_hash, cli_version, decision, reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(component_hash, prompt_hash, cli_version) DO UPDATE SET
       decision = excluded.decision,
       reason = excluded.reason,
       updated_at = excluded.updated_at`,
  ).run(componentHash, promptHash, cliVersion, decision, reason, now, now);
}

export function lookupSelectCache(
  db: DatabaseSync,
  componentHash: string,
  promptHash: string,
  cliVersion: string,
): SelectCacheEntry | null {
  const row = db
    .prepare(
      `SELECT component_hash, prompt_hash, cli_version, decision, reason, created_at, updated_at
       FROM select_cache
       WHERE component_hash = ? AND prompt_hash = ? AND cli_version = ?`,
    )
    .get(componentHash, promptHash, cliVersion) as
    | {
        component_hash: string;
        prompt_hash: string;
        cli_version: string;
        decision: string;
        reason: string | null;
        created_at: string;
        updated_at: string;
      }
    | undefined;
  if (!row) return null;
  return {
    componentHash: row.component_hash,
    promptHash: row.prompt_hash,
    cliVersion: row.cli_version,
    decision: row.decision as SelectDecision,
    reason: row.reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
