import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getOrCreateSession,
  loadCDFComponents,
  loadRawComponents,
  loadScopeComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const component = (name: string, reviewReasons: string[]) => ({
  name,
  source: `src/${name}.tsx`,
  framework: 'react' as const,
  props: [],
  slots: [],
  reviewReasons,
});

describe('extraction review reasons', () => {
  it('are stored as review signals and read back by the component and scope loaders', () => {
    const db = openPipelineDb(':memory:');
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      storeRawComponents(db, sessionId, [
        component('Provider', ['zero-surface:rendered-ui', 'non-authorable:context provider']),
        component('Card', []),
      ]);

      expect(
        db
          .prepare("SELECT reason, certainty, pointer FROM component_signals WHERE category = 'review' ORDER BY reason")
          .all(),
      ).toEqual([
        { reason: 'non-authorable:context provider', certainty: 'unknown', pointer: null },
        { reason: 'zero-surface:rendered-ui', certainty: 'unknown', pointer: null },
      ]);
      expect(loadRawComponents(db, sessionId).map((c) => [c.name, c.reviewReasons])).toEqual([
        ['Provider', ['non-authorable:context provider', 'zero-surface:rendered-ui']],
        ['Card', []],
      ]);
      expect(loadScopeComponents(db, sessionId).map((c) => [c.name, c.aiReason])).toEqual([
        ['Card', null],
        ['Provider', 'context provider'],
      ]);
      expect(db.prepare('PRAGMA table_info(raw_components)').all()).not.toContainEqual(
        expect.objectContaining({ name: 'review_reasons' }),
      );
    } finally {
      db.close();
    }
  });
});

describe('a database written before review signals', () => {
  it('moves review reasons to signals and holds a kept review draft', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-signals-'));
    dirs.push(dir);
    const path = join(dir, 'pipeline.db');
    const setup = openPipelineDb(path);
    const { sessionId } = getOrCreateSession(setup, 'new', undefined, { command: 'analyze extract' });
    storeRawComponents(setup, sessionId, [component('Card', []), component('Panel', []), component('Badge', [])]);
    const ids = new Map(loadRawComponents(setup, sessionId).map((c) => [c.name, c.component_id]));
    setup.exec("ALTER TABLE raw_components ADD COLUMN review_reasons TEXT NOT NULL DEFAULT '[]'");
    setup.exec("DELETE FROM component_signals WHERE category = 'review'");
    setup
      .prepare("UPDATE raw_components SET review_reasons = ? WHERE name = 'Card'")
      .run(JSON.stringify(['props-missing-description']));
    const draft = { $type: 'component', $properties: { label: { $type: 'impossible', $category: 'content' } } };
    setup
      .prepare("UPDATE raw_components SET status = 'generated', cdf_schema = ? WHERE name = 'Panel'")
      .run(JSON.stringify({ entry: draft, error: 'Invalid type', agentOutput: 'reply', allowedComponentNames: [] }));
    setup
      .prepare("UPDATE raw_components SET status = 'generated', cdf_schema = ? WHERE name = 'Badge'")
      .run(JSON.stringify({ entry: draft, error: 'No call recorded' }));
    setup
      .prepare(
        `INSERT INTO agent_calls (session_id, agent, subject_id, attempt, status, cache_key, duration_ms, created_at, reply_text)
         VALUES (?, 'components', ?, 2, 'rejected', 'k', 1, 't', 'reply')`,
      )
      .run(sessionId, ids.get('Panel')!);
    setup.close();

    const db = openPipelineDb(path);
    try {
      expect(db.prepare('PRAGMA table_info(raw_components)').all()).not.toContainEqual(
        expect.objectContaining({ name: 'review_reasons' }),
      );
      expect(
        db
          .prepare(
            "SELECT component_id, category, reason, pointer FROM component_signals WHERE category IN ('review', 'hold') ORDER BY reason",
          )
          .all(),
      ).toEqual([
        {
          component_id: ids.get('Panel'),
          category: 'hold',
          reason: 'Invalid type',
          pointer: `components:${ids.get('Panel')}:2`,
        },
        { component_id: ids.get('Badge'), category: 'hold', reason: 'No call recorded', pointer: null },
        { component_id: ids.get('Card'), category: 'review', reason: 'props-missing-description', pointer: null },
      ]);
      expect(db.prepare("SELECT status FROM raw_components WHERE name = 'Panel'").get()).toEqual({ status: 'held' });
      expect(loadCDFComponents(db, sessionId, undefined, { includeHeld: true })).toContainEqual({
        componentId: ids.get('Panel'),
        key: 'Panel',
        entry: draft,
      });
      expect(loadCDFComponents(db, sessionId).map((c) => c.key)).toEqual([]);
    } finally {
      db.close();
    }
  });
});
