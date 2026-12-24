import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';
import {
  applyToolCalls,
  filterUnknownSlotAllowedComponents,
  getOrCreateSession,
  loadCDFComponents,
  loadRawComponents,
  openPipelineDb,
  storeCDFComponents,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import {
  componentReferences,
  sessionSlotTargetNames,
} from '../../src/persistence/src/session/repositories/component-links.js';
import { replaceRemoteEntities } from '../../src/persistence/src/session/repositories/remote-entities.js';
import { spaceWithComponents } from '../helpers/space-entities.js';
import {
  loadUnresolvedSlotChildren,
  replaceComponentSignals,
} from '../../src/persistence/src/session/repositories/component-signals.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { detectSlotCycles } from '../../src/steps/apply/src/helpers/detect-slot-cycles.js';

const component = (name: string, allowed?: string[], source = `src/${name}.tsx`): RawComponentDefinition => ({
  name,
  source,
  framework: 'react',
  props: [],
  slots: allowed ? [{ name: 'children', isDefault: true, allowedComponents: allowed }] : [],
});
const id = (name: string, source = `src/${name}.tsx`) => deriveComponentId(name, source);

describe('component links', () => {
  let db: DatabaseSync;
  let sessionId: string;
  const links = () =>
    db
      .prepare(
        'SELECT parent_id, kind, slot_name, child_id, decided_by FROM component_links WHERE session_id = ? ORDER BY parent_id, decided_by, child_id',
      )
      .all(sessionId);
  const references = () =>
    db
      .prepare(
        "SELECT component_id, subject_name, slot_name, pointer FROM component_signals WHERE session_id = ? AND category = 'reference' ORDER BY subject_name",
      )
      .all(sessionId);
  const cdfSlot = (name: string) =>
    loadCDFComponents(db, sessionId).find((c) => c.key === name)!.entry.$slots?.['children']?.$allowedComponents;

  beforeEach(() => {
    db = openPipelineDb(':memory:');
    sessionId = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  });
  afterEach(() => db.close());

  it('gives extracted, accepted and generated locals and space sys ids as slot targets, never rejected ones', () => {
    const statuses = ['extracted', 'accepted', 'generated', 'rejected', 'generate-rejected', 'interrupted'];
    storeRawComponents(
      db,
      sessionId,
      statuses.map((status) => component(status)),
    );
    const setStatus = db.prepare('UPDATE raw_components SET status = ? WHERE session_id = ? AND name = ?');
    for (const status of statuses) setStatus.run(status, sessionId, status);
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['hero-id']));
    expect([...sessionSlotTargetNames(db, sessionId)].sort()).toEqual([
      'accepted',
      'extracted',
      'generated',
      'hero-id',
    ]);
  });

  it('links extracted slot children by id and keeps an unknown name as a reference signal', () => {
    storeRawComponents(db, sessionId, [
      component('Card', ['Button', 'Missing']),
      component('Button'),
      component('Button', undefined, 'src/legacy/Button.tsx'),
    ]);
    expect(links()).toEqual(
      [id('Button'), id('Button', 'src/legacy/Button.tsx')].sort().map((child) => ({
        parent_id: id('Card'),
        kind: 'slot',
        slot_name: 'children',
        child_id: child,
        decided_by: 'host',
      })),
    );
    expect(references()).toEqual([
      { component_id: id('Card'), subject_name: 'Missing', slot_name: 'children', pointer: null },
    ]);
    expect(loadRawComponents(db, sessionId).find((c) => c.name === 'Card')!.slots[0]!.allowedComponents).toEqual([
      'Button',
    ]);
    expect(
      db
        .prepare('EXPLAIN QUERY PLAN SELECT parent_id FROM component_links WHERE session_id = ? AND child_id = ?')
        .all('s', 'c'),
    ).toEqual([expect.objectContaining({ detail: expect.stringContaining('idx_component_links_child') })]);
  });

  it('writes classify_slot children as generate links, including a space component', () => {
    storeRawComponents(db, sessionId, [component('Card', []), component('Button')]);
    const result = applyToolCalls(
      db,
      sessionId,
      id('Card'),
      'Card',
      [{ tool: 'classify_slot', slot: 'children', allowed_components: ['Button', 'Hero', 'Nope'] }],
      [],
      {
        componentReferences: componentReferences([['Button', id('Button')]], [['Hero', 'remote:hero-id']]),
      },
    );
    expect(result.warnings).toEqual(["Card: classify_slot 'children' — dropped unknown allowed component 'Nope'"]);
    expect(links()).toEqual([
      { parent_id: id('Card'), kind: 'slot', slot_name: 'children', child_id: id('Button'), decided_by: 'generate' },
      {
        parent_id: id('Card'),
        kind: 'slot',
        slot_name: 'children',
        child_id: 'remote:hero-id',
        decided_by: 'generate',
      },
    ]);
    expect(cdfSlot('Card')).toEqual(['Button', 'hero-id']);
  });

  it('keeps who decided an unchanged review child and records a typed unknown name as a reference signal', () => {
    storeRawComponents(db, sessionId, [component('Card', ['Button']), component('Button'), component('Badge')]);
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['hero-id']));
    storeCDFComponents(db, sessionId, [
      {
        componentId: id('Card'),
        key: 'Card',
        entry: {
          $type: 'component',
          $properties: {},
          $slots: { children: { $allowedComponents: ['Button', 'Badge', 'hero-id', 'Typo'] } },
        },
      },
    ]);
    expect(links()).toEqual([
      { parent_id: id('Card'), kind: 'slot', slot_name: 'children', child_id: id('Button'), decided_by: 'host' },
      { parent_id: id('Card'), kind: 'slot', slot_name: 'children', child_id: id('Badge'), decided_by: 'user' },
      { parent_id: id('Card'), kind: 'slot', slot_name: 'children', child_id: 'remote:hero-id', decided_by: 'user' },
    ]);
    expect(references()).toEqual([
      { component_id: id('Card'), subject_name: 'Typo', slot_name: 'children', pointer: null },
    ]);
    expect(cdfSlot('Card')).toEqual(['Badge', 'Button', 'hero-id']);
  });

  it('drops children outside the generation references and resolves held names against the space', () => {
    storeRawComponents(db, sessionId, [component('Card', ['Rejected', 'Hero', 'Missing']), component('Rejected')]);
    const dropped = filterUnknownSlotAllowedComponents(
      db,
      sessionId,
      componentReferences([['Card', id('Card')]], [['Hero', 'remote:hero-id']]),
    );
    expect(dropped).toEqual([
      { componentId: id('Card'), componentName: 'Card', slotName: 'children', allowedComponent: 'Rejected' },
      { componentId: id('Card'), componentName: 'Card', slotName: 'children', allowedComponent: 'Missing' },
    ]);
    expect(links()).toEqual([
      { parent_id: id('Card'), kind: 'slot', slot_name: 'children', child_id: 'remote:hero-id', decided_by: 'host' },
    ]);
    expect(references()).toEqual([]);
  });

  it('holds a typed unknown review child for the push gate until a save resolves it', () => {
    storeRawComponents(db, sessionId, [component('Card', ['Button']), component('Button')]);
    const save = (allowed: string[]) =>
      storeCDFComponents(db, sessionId, [
        {
          componentId: id('Card'),
          key: 'Card',
          entry: { $type: 'component', $properties: {}, $slots: { children: { $allowedComponents: allowed } } },
        },
      ]);
    save(['Buton']);
    expect(loadUnresolvedSlotChildren(db, sessionId)).toEqual([
      { componentId: id('Card'), key: 'Card', slotName: 'children', name: 'Buton' },
    ]);
    save(['Button']);
    expect(loadUnresolvedSlotChildren(db, sessionId)).toEqual([]);
  });

  it('keeps reference signals when the captured signals are replaced', () => {
    storeRawComponents(db, sessionId, [component('Card', ['Missing'])]);
    replaceComponentSignals(db, sessionId, []);
    expect(references()).toEqual([
      { component_id: id('Card'), subject_name: 'Missing', slot_name: 'children', pointer: null },
    ]);
  });

  it('keeps links to space components that a later fetch still returns', () => {
    storeRawComponents(db, sessionId, [component('Card', [])]);
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['hero-id', 'old-id']));
    applyToolCalls(
      db,
      sessionId,
      id('Card'),
      'Card',
      [{ tool: 'classify_slot', slot: 'children', allowed_components: ['hero-id', 'old-id'] }],
      [],
    );
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['hero-id', 'new-id']));
    expect(links()).toEqual([
      {
        parent_id: id('Card'),
        kind: 'slot',
        slot_name: 'children',
        child_id: 'remote:hero-id',
        decided_by: 'generate',
      },
    ]);
    expect(
      db
        .prepare("SELECT component_id FROM components WHERE session_id = ? AND origin = 'remote' ORDER BY 1")
        .all(sessionId),
    ).toEqual([{ component_id: 'remote:hero-id' }, { component_id: 'remote:new-id' }]);
  });

  it('finds the same cycle from link rows as from the extracted names', () => {
    const extracted = [component('Card', ['Panel']), component('Panel', ['Card'])];
    storeRawComponents(db, sessionId, extracted);
    db.prepare("UPDATE raw_components SET status = 'generated' WHERE session_id = ?").run(sessionId);
    const fromNames = detectSlotCycles(
      extracted.map((c) => ({
        key: c.name,
        entry: {
          $type: 'component' as const,
          $properties: {},
          $slots: { children: { $allowedComponents: c.slots[0]!.allowedComponents } },
        },
      })),
    );
    expect(fromNames).toHaveLength(1);
    expect(detectSlotCycles(loadCDFComponents(db, sessionId))).toEqual(fromNames);
  });
});

describe('component links migration', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('moves name-keyed slot children into links, keeps an unknown child as a reference signal, and drops the old table', () => {
    dir = mkdtempSync(join(tmpdir(), 'component-links-'));
    const path = join(dir, 'pipeline.db');
    let db = openPipelineDb(path);
    const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
    storeRawComponents(db, sessionId, [component('Card', []), component('Button')]);
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['hero-id']));
    db.exec(`
      CREATE TABLE raw_slot_allowed_components (
        session_id TEXT NOT NULL, component_id TEXT NOT NULL, slot_name TEXT NOT NULL,
        position INTEGER NOT NULL, allowed_component TEXT NOT NULL,
        PRIMARY KEY (session_id, component_id, slot_name, position));
    `);
    const insert = db.prepare('INSERT INTO raw_slot_allowed_components VALUES (?, ?, ?, ?, ?)');
    ['Button', 'hero-id', 'Gone'].forEach((name, i) => insert.run(sessionId, id('Card'), 'children', i, name));
    db.close();
    db = openPipelineDb(path);
    try {
      expect(
        db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'raw_slot_allowed_components'").get(),
      ).toBeUndefined();
      expect(
        db
          .prepare('SELECT child_id, decided_by FROM component_links WHERE session_id = ? ORDER BY child_id')
          .all(sessionId),
      ).toEqual([
        { child_id: id('Button'), decided_by: 'host' },
        { child_id: 'remote:hero-id', decided_by: 'host' },
      ]);
      expect(
        db
          .prepare(
            'SELECT component_id, category, reason, slot_name, subject_name FROM component_signals WHERE session_id = ?',
          )
          .all(sessionId),
      ).toEqual([
        {
          component_id: id('Card'),
          category: 'reference',
          reason: 'unknown-slot-child',
          slot_name: 'children',
          subject_name: 'Gone',
        },
      ]);
    } finally {
      db.close();
    }
  });

  it('rebuilds a signals table whose pointer is required, moving a reference slot out of the pointer', () => {
    dir = mkdtempSync(join(tmpdir(), 'component-signals-'));
    const path = join(dir, 'pipeline.db');
    let db = openPipelineDb(path);
    const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
    storeRawComponents(db, sessionId, [component('Card', [])]);
    db.exec(`
      DROP TABLE component_signals;
      CREATE TABLE component_signals (
        session_id TEXT NOT NULL, component_id TEXT NOT NULL, signal_id TEXT NOT NULL, category TEXT NOT NULL,
        reason TEXT NOT NULL, certainty TEXT NOT NULL, subject_id TEXT, subject_name TEXT, pointer TEXT NOT NULL,
        resolved_by TEXT, PRIMARY KEY (session_id, component_id, signal_id)) WITHOUT ROWID;
    `);
    const insert = db.prepare('INSERT INTO component_signals VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)');
    insert.run(sessionId, id('Card'), 'a', 'rejected-call', 'unknown-component', 'unknown', 'Tag', 'record-1');
    insert.run(sessionId, id('Card'), 'b', 'reference', 'unknown-slot-child', 'unknown', 'Typo', 'children');
    insert.run(sessionId, 'gone', 'c', 'caller-unknown', 'r', 'unknown', null, 'record-2');
    db.close();
    db = openPipelineDb(path);
    try {
      expect(
        db.prepare('SELECT signal_id, slot_name, pointer FROM component_signals ORDER BY signal_id').all(),
      ).toEqual([
        { signal_id: 'a', slot_name: null, pointer: 'record-1' },
        { signal_id: 'b', slot_name: 'children', pointer: null },
      ]);
      expect(
        db
          .prepare('PRAGMA foreign_key_list(component_signals)')
          .all()
          .map((row) => [row.table, row.from]),
      ).toEqual([
        ['components', 'session_id'],
        ['components', 'component_id'],
      ]);
    } finally {
      db.close();
    }
  });
});
