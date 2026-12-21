import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import {
  getOrCreateSession,
  loadScopeComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';

const component = (name: string, source: string, allowed: string[] = []) => ({
  name,
  source,
  framework: 'react' as const,
  props: [],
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
      component('Card', 'src/Card.tsx', ['Button', 'Missing']),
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
});
