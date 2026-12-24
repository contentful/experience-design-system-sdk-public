import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import {
  getOrCreateSession,
  loadScopeComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';

const component = (name: string, source: string, allowed: string[] = [], props: string[] = []) => ({
  name,
  source,
  framework: 'react' as const,
  props: props.map((prop) => ({ name: prop, type: 'object', required: false })),
  slots: allowed.length > 0 ? [{ name: 'children', isDefault: false, allowedComponents: allowed }] : [],
});

describe('loadScopeComponents', () => {
  let db: DatabaseSync;
  let sessionId: string;

  beforeEach(() => {
    db = openPipelineDb(':memory:');
    sessionId = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
    storeRawComponents(db, sessionId, [
      component('Button', 'src/Button.tsx'),
      component('Button', 'src/legacy/Button.tsx'),
      component('Card', 'src/Card.tsx', ['Button', 'Missing'], ['meta', 'theme', 'stale', 'label']),
    ]);
  });

  afterEach(() => db.close());

  it('links a slot to every component with the allowed name, by id, and drops names with no component', () => {
    const card = loadScopeComponents(db, sessionId).find((row) => row.name === 'Card')!;
    expect(card.slots).toEqual([
      {
        name: 'children',
        allowedComponentIds: [
          deriveComponentId('Button', 'src/Button.tsx'),
          deriveComponentId('Button', 'src/legacy/Button.tsx'),
        ].sort(),
      },
    ]);
  });

  it('lists the props with a stored model candidate, named by export key, and drops a model stored beside native', () => {
    const store = db.prepare(
      `UPDATE raw_props SET representation_candidates_json = ? WHERE session_id = ? AND name = ?`,
    );
    const candidates = (...strategies: string[]) =>
      JSON.stringify({
        candidateSetHash: 'h',
        candidates: strategies.map((strategy, i) => ({ id: `c${i}`, strategy })),
      });
    store.run(candidates('component-model'), sessionId, 'meta');
    store.run(candidates('native'), sessionId, 'theme');
    store.run(candidates('native', 'component-model'), sessionId, 'stale');
    db.prepare(`UPDATE raw_components SET name_qualifier = 'Ui' WHERE session_id = ? AND name = 'Card'`).run(sessionId);

    const rows = loadScopeComponents(db, sessionId);
    expect(rows.find((row) => row.name === 'Card')!.models).toEqual([{ property: 'meta', name: 'UiCard.meta' }]);
    expect(rows.filter((row) => row.name === 'Button').map((row) => row.models)).toEqual([[], []]);
  });
});
