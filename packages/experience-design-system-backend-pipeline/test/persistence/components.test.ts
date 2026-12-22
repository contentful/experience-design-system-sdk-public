import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import { replaceRemoteEntities } from '../../src/persistence/src/session/repositories/remote-entities.js';
import { spaceWithComponents } from '../helpers/space-entities.js';
import { replaceComponentSignals } from '../../src/persistence/src/session/repositories/component-signals.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';

const component = (name: string): RawComponentDefinition => ({
  name,
  source: `/src/${name}.tsx`,
  framework: 'react',
  props: [{ name: 'label', type: 'string', required: true }],
  slots: [],
});

const identities = (db: DatabaseSync, sessionId: string) =>
  db
    .prepare('SELECT component_id AS id, origin FROM components WHERE session_id=? ORDER BY origin, component_id')
    .all(sessionId)
    .map((row) => ({ ...row }));

const count = (db: DatabaseSync, table: string, sessionId: string) =>
  (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE session_id=?`).get(sessionId) as { n: number }).n;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('components', () => {
  it('gives extracted and review-created ids a local origin and space ids a remote origin', () => {
    const db = session.openPipelineDb(':memory:');
    const { sessionId } = session.getOrCreateSession(db, undefined, undefined, { command: 'analyze extract' });
    session.storeRawComponents(db, sessionId, [component('Card')]);
    session.storeCDFComponents(db, sessionId, [
      {
        componentId: 'review-badge',
        key: 'Badge',
        entry: { $description: 'new', $properties: {}, $slots: {} } as never,
      },
    ]);
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['space-card']));

    const [card] = session.loadRawComponents(db, sessionId);
    const badge = db.prepare("SELECT component_id FROM raw_components WHERE name='Badge'").get() as {
      component_id: string;
    };
    expect(identities(db, sessionId)).toEqual(
      [
        { id: card!.component_id, origin: 'local' },
        { id: badge.component_id, origin: 'local' },
        { id: 'remote:space-card', origin: 'remote' },
      ].sort((a, b) => a.origin.localeCompare(b.origin) || a.id.localeCompare(b.id)),
    );
  });

  it('keeps space ids when extraction replaces the local components, and replaces them on a new fetch', () => {
    const db = session.openPipelineDb(':memory:');
    const { sessionId } = session.getOrCreateSession(db, undefined, undefined, { command: 'analyze extract' });
    session.storeRawComponents(db, sessionId, [component('Card'), component('Header')]);
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['a', 'b']));
    session.storeRawComponents(db, sessionId, [component('Card')]);
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['b']));

    expect(identities(db, sessionId).map((row) => row.id)).toEqual([
      session.loadRawComponents(db, sessionId)[0]!.component_id,
      'remote:b',
    ]);
  });

  it('cascades a deleted component to its local detail and signals', () => {
    const db = session.openPipelineDb(':memory:');
    const { sessionId } = session.getOrCreateSession(db, undefined, undefined, { command: 'analyze extract' });
    session.storeRawComponents(db, sessionId, [component('Card')]);
    const [card] = session.loadRawComponents(db, sessionId);
    replaceComponentSignals(db, sessionId, [
      {
        componentId: card!.component_id,
        signalId: 's',
        category: 'caller-unknown',
        reason: 'r',
        certainty: 'unknown',
        subjectId: null,
        subjectName: null,
        pointer: 'p',
      },
    ]);

    db.prepare('DELETE FROM components WHERE session_id=? AND component_id=?').run(sessionId, card!.component_id);

    expect([
      count(db, 'raw_components', sessionId),
      count(db, 'raw_props', sessionId),
      count(db, 'component_signals', sessionId),
    ]).toEqual([0, 0, 0]);
  });

  it('rejects detail and signal rows for an id that has no identity row', () => {
    const db = session.openPipelineDb(':memory:');
    const { sessionId } = session.getOrCreateSession(db, undefined, undefined, { command: 'analyze extract' });
    expect(() =>
      db
        .prepare(
          `INSERT INTO raw_components (session_id, component_id, name, source, framework, extracted_at) VALUES (?, 'x', 'X', '', 'react', '')`,
        )
        .run(sessionId),
    ).toThrow(/FOREIGN KEY/);
    expect(() =>
      db
        .prepare(
          `INSERT INTO component_signals (session_id, component_id, signal_id, category, reason, certainty, pointer) VALUES (?, 'x', 's', 'c', 'r', 'u', 'p')`,
        )
        .run(sessionId),
    ).toThrow(/FOREIGN KEY/);
  });

  it('shows the file text in the review panel when the source is a file, and the source string otherwise', () => {
    const dir = mkdtempSync(join(tmpdir(), 'components-review-'));
    dirs.push(dir);
    const file = join(dir, 'Card.tsx');
    writeFileSync(file, 'export const Card = () => null;');
    const db = session.openPipelineDb(':memory:');
    const { sessionId } = session.getOrCreateSession(db, undefined, undefined, { command: 'analyze extract' });
    session.storeRawComponents(db, sessionId, [
      { ...component('Card'), source: file },
      { ...component('Panel'), source: 'Panel and PanelBody' },
    ]);
    const [card, panel] = session.loadRawComponents(db, sessionId);

    expect(session.loadComponentReviewMetadata(db, sessionId, card!.component_id)).toMatchObject({
      sourcePath: file,
      componentSource: 'export const Card = () => null;',
    });
    expect(session.loadComponentReviewMetadata(db, sessionId, panel!.component_id)).toMatchObject({
      sourcePath: 'Panel and PanelBody',
      componentSource: 'Panel and PanelBody',
    });
  });

  it('stores an omission proof by captured file id and leaves unbound or absent proofs empty', () => {
    const db = session.openPipelineDb(':memory:');
    const { sessionId } = session.getOrCreateSession(db, undefined, undefined, { command: 'analyze extract' });
    const call = {
      fileId: 'src-1',
      canonicalPath: '/project/Card.tsx',
      textHash: 'hash',
      startLine: 2,
      endLine: 2,
      startOffset: 40,
      endOffset: 55,
      binding: 'verified' as const,
    };
    const proof = { kind: 'runtime-callback' as const, calls: [call] };
    session.storeRawComponents(db, sessionId, [
      {
        ...component('Card'),
        props: [
          { name: 'label', type: 'string', required: true },
          { name: 'legacy', type: 'string', required: false, omissionProof: proof },
          {
            name: 'stale',
            type: 'string',
            required: false,
            omissionProof: { ...proof, calls: [call, { ...call, binding: 'changed' as const }] },
          },
        ],
      },
    ]);
    const rows = db
      .prepare('SELECT name, omission_proof_json FROM raw_props WHERE session_id=? ORDER BY position')
      .all(sessionId)
      .map((row) => ({ ...row }));
    expect(rows).toEqual([
      { name: 'label', omission_proof_json: null },
      {
        name: 'legacy',
        omission_proof_json: JSON.stringify({
          kind: 'runtime-callback',
          calls: [{ fileId: 'src-1', start: 40, end: 55 }],
        }),
      },
      { name: 'stale', omission_proof_json: null },
    ]);
    const loaded = session.loadRawComponents(db, sessionId)[0]!.props;
    expect(loaded.map((prop) => prop.omissionProof?.calls)).toEqual([
      undefined,
      [
        {
          fileId: 'src-1',
          canonicalPath: null,
          textHash: null,
          startLine: null,
          endLine: null,
          startOffset: 40,
          endOffset: 55,
          binding: 'verified',
        },
      ],
      undefined,
    ]);
    session.storeRawComponents(db, sessionId, [{ ...component('Card'), props: loaded }]);
    expect(db.prepare("SELECT omission_proof_json FROM raw_props WHERE name = 'legacy'").get()).toEqual({
      omission_proof_json: rows[1]!.omission_proof_json,
    });
  });

  it('writes stored representation candidates per prop and leaves props without them empty', () => {
    const db = session.openPipelineDb(':memory:');
    const { sessionId } = session.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
    const card = {
      ...component('Card'),
      props: [...component('Card').props, { name: 'tone', type: 'string', required: false }],
    };
    const id = deriveComponentId(card.name, card.source);
    session.storeRawComponents(db, sessionId, [card], {
      representationCandidates: new Map([
        [id, new Map([['label', { candidates: '{"status":"prepared"}', defaults: '{"state":"value","value":"x"}' }]])],
      ]),
    });
    expect(
      db
        .prepare(
          'SELECT name, representation_candidates_json AS candidates, source_defaults_json AS defaults FROM raw_props ORDER BY name',
        )
        .all()
        .map((row) => ({ ...row })),
    ).toEqual([
      { name: 'label', candidates: '{"status":"prepared"}', defaults: '{"state":"value","value":"x"}' },
      { name: 'tone', candidates: null, defaults: null },
    ]);
  });

  it('stores no source_path column', () => {
    const db = session.openPipelineDb(':memory:');
    const columns = db.prepare('PRAGMA table_info(raw_components)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).not.toContain('source_path');
  });

  it('backfills an existing database and keeps its detail rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'components-migration-'));
    dirs.push(dir);
    const path = join(dir, 'pipeline.db');
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE sessions (id TEXT NOT NULL PRIMARY KEY, name TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE raw_components (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        component_id TEXT NOT NULL,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        framework TEXT NOT NULL,
        extracted_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'extracted',
        cdf_schema TEXT,
        description TEXT,
        source_path TEXT,
        PRIMARY KEY (session_id, component_id)
      );
      CREATE TABLE raw_props (
        session_id TEXT NOT NULL, component_id TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL,
        required INTEGER NOT NULL CHECK (required IN (0, 1)), category TEXT, default_value TEXT, description TEXT,
        token_reference TEXT, position INTEGER NOT NULL, cdf_type TEXT, cdf_category TEXT, cdf_token_kind TEXT,
        PRIMARY KEY (session_id, component_id, name),
        FOREIGN KEY (session_id, component_id) REFERENCES raw_components(session_id, component_id) ON DELETE CASCADE
      );
      INSERT INTO sessions VALUES ('s1', NULL, '', ''), ('s2', NULL, '', '');
      INSERT INTO raw_components (session_id, component_id, name, source, framework, extracted_at, status, description, source_path)
        VALUES ('s1', 'c1', 'Card', '/src/Card.tsx', 'react', 't', 'generated', 'd', '/src/Card.tsx'),
               ('s2', 'c2', 'Tag', '/src/Tag.svelte', 'svelte', 't', 'extracted', NULL, NULL);
      INSERT INTO raw_props (session_id, component_id, name, type, required, position) VALUES ('s1', 'c1', 'label', 'string', 1, 0);
    `);
    old.close();

    const db = session.openPipelineDb(path);
    expect([...identities(db, 's1'), ...identities(db, 's2')]).toEqual([
      { id: 'c1', origin: 'local' },
      { id: 'c2', origin: 'local' },
    ]);
    expect(
      db
        .prepare('SELECT session_id, component_id, name, source, status, description FROM raw_components ORDER BY 1')
        .all()
        .map((row) => ({ ...row })),
    ).toEqual([
      {
        session_id: 's1',
        component_id: 'c1',
        name: 'Card',
        source: '/src/Card.tsx',
        status: 'generated',
        description: 'd',
      },
      {
        session_id: 's2',
        component_id: 'c2',
        name: 'Tag',
        source: '/src/Tag.svelte',
        status: 'extracted',
        description: null,
      },
    ]);
    expect(count(db, 'raw_props', 's1')).toBe(1);
    expect({ ...db.prepare('SELECT omission_proof_json FROM raw_props').get() }).toEqual({ omission_proof_json: null });
    expect({ ...db.prepare('SELECT representation_candidates_json AS candidates FROM raw_props').get() }).toEqual({
      candidates: null,
    });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();

    const reopened = session.openPipelineDb(path);
    expect(identities(reopened, 's1')).toHaveLength(1);
    reopened.prepare('DELETE FROM sessions WHERE id=?').run('s1');
    expect([count(reopened, 'raw_components', 's1'), count(reopened, 'raw_props', 's1')]).toEqual([0, 0]);
    reopened.close();
  });
});
