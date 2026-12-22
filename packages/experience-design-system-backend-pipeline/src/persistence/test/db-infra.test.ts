import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  getOrCreateSession,
  getPipelineDbPath,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../src/session/repositories/db.js';
import { configRoot } from '../src/session/helpers/config-root.js';

describe('openPipelineDb + schema', () => {
  let dbDir: string;
  const prevEdsHome = process.env['EDS_HOME'];
  const prevDbPath = process.env['EDS_PIPELINE_DB_PATH'];

  beforeEach(() => {
    dbDir = mkdtempSync(join(tmpdir(), 'pipeline-db-'));
    process.env['EDS_HOME'] = dbDir;
    delete process.env['EDS_PIPELINE_DB_PATH'];
  });

  afterEach(() => {
    rmSync(dbDir, { recursive: true, force: true });
    if (prevEdsHome === undefined) delete process.env['EDS_HOME'];
    else process.env['EDS_HOME'] = prevEdsHome;
    if (prevDbPath === undefined) delete process.env['EDS_PIPELINE_DB_PATH'];
    else process.env['EDS_PIPELINE_DB_PATH'] = prevDbPath;
  });

  it('resolves db path under configRoot by default', () => {
    expect(getPipelineDbPath()).toBe(join(configRoot(), 'pipeline.db'));
  });

  it('honors EDS_PIPELINE_DB_PATH override', () => {
    process.env['EDS_PIPELINE_DB_PATH'] = '/tmp/override.db';
    expect(getPipelineDbPath()).toBe('/tmp/override.db');
  });

  it('creates a fresh db with the expected tables', () => {
    const db = openPipelineDb(join(dbDir, 'pipeline.db'));
    try {
      const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{
        name: string;
      }>;
      const names = rows.map((r) => r.name);
      expect(names).toContain('sessions');
      expect(names).toContain('steps');
      expect(names).toContain('raw_components');
      expect(names).toContain('raw_props');
      expect(names).toContain('raw_slots');
    } finally {
      db.close();
    }
  });

  it('drops the session cache tables an older version created', () => {
    const path = join(dbDir, 'pipeline.db');
    const retired = ['composition_cache', 'extract_cache', 'generation_cache', 'select_cache', 'selection_cache'];
    const old = new DatabaseSync(path);
    for (const name of retired) old.exec(`CREATE TABLE ${name} (input_hash TEXT PRIMARY KEY)`);
    old.exec('CREATE INDEX idx_generation_cache_entity ON generation_cache(input_hash)');
    old.close();

    const db = openPipelineDb(path);
    try {
      const names = (
        db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(names).toContain('sessions');
      expect(names.filter((name) => name.includes('cache'))).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('drops the per-component source evidence table an older version created', () => {
    const path = join(dbDir, 'pipeline.db');
    const first = openPipelineDb(path);
    const { sessionId } = getOrCreateSession(first, 'new', undefined, { command: 'analyze extract' });
    storeRawComponents(first, sessionId, [
      { name: 'Card', source: 'src/Card.tsx', framework: 'react', props: [], slots: [] },
    ]);
    first.exec(`CREATE TABLE raw_component_source_evidence (
      session_id TEXT NOT NULL,
      component_id TEXT NOT NULL,
      fact_schema_version INTEGER,
      candidates_json TEXT,
      alternate_sources_json TEXT,
      component_facts_json TEXT,
      PRIMARY KEY (session_id, component_id),
      FOREIGN KEY (session_id, component_id) REFERENCES raw_components(session_id, component_id) ON DELETE CASCADE
    )`);
    first
      .prepare(
        `INSERT INTO raw_component_source_evidence (session_id, component_id, fact_schema_version, candidates_json)
         SELECT session_id, component_id, 4, '[]' FROM raw_components`,
      )
      .run();
    first.close();

    const db = openPipelineDb(path);
    try {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'raw_component_source_evidence'").all()).toEqual(
        [],
      );
      expect(loadRawComponents(db, sessionId).map((component) => component.name)).toEqual(['Card']);
    } finally {
      db.close();
    }
  });

  it('drops the unread tables and redundant indexes an older version created', () => {
    const path = join(dbDir, 'pipeline.db');
    openPipelineDb(path).close();
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE IF NOT EXISTS extraction_source_diagnostics (session_id TEXT NOT NULL PRIMARY KEY, payload_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scanned_files (session_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (session_id, path));
      CREATE INDEX IF NOT EXISTS idx_scanned_files_session ON scanned_files(session_id);
      CREATE INDEX IF NOT EXISTS idx_steps_session ON steps(session_id);
      CREATE INDEX IF NOT EXISTS idx_raw_props_session ON raw_props(session_id, component_id);
      CREATE INDEX IF NOT EXISTS idx_raw_slots_session ON raw_slots(session_id, component_id);
      CREATE INDEX IF NOT EXISTS idx_raw_tokens_session ON raw_tokens(session_id);
      CREATE INDEX IF NOT EXISTS idx_raw_token_groups_session ON raw_token_groups(session_id);
    `);
    old.close();

    const db = openPipelineDb(path);
    try {
      const names = (
        db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(names).toContain('steps');
      expect(names).toContain('idx_steps_command');
      expect(names).toContain('idx_raw_components_session');
      for (const retired of [
        'extraction_source_diagnostics',
        'scanned_files',
        'idx_scanned_files_session',
        'idx_steps_session',
        'idx_raw_props_session',
        'idx_raw_slots_session',
        'idx_raw_tokens_session',
        'idx_raw_token_groups_session',
      ])
        expect(names).not.toContain(retired);
    } finally {
      db.close();
    }
  });

  it('keeps the insertion-order index that ordered component reads use', () => {
    const db = openPipelineDb(join(dbDir, 'pipeline.db'));
    try {
      const plan = (
        db
          .prepare('EXPLAIN QUERY PLAN SELECT name FROM raw_components WHERE session_id = ? ORDER BY rowid')
          .all('s') as Array<{ detail: string }>
      ).map((row) => row.detail);
      expect(plan.join(' ')).toContain('idx_raw_components_session');
      expect(plan.join(' ')).not.toContain('TEMP B-TREE');
    } finally {
      db.close();
    }
  });

  it('enables WAL journaling', () => {
    const db = openPipelineDb(join(dbDir, 'pipeline.db'));
    try {
      const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      expect(row.journal_mode.toLowerCase()).toBe('wal');
    } finally {
      db.close();
    }
  });
});
