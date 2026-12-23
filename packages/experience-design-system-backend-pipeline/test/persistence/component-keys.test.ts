import { describe, expect, it } from 'vitest';
import {
  getOrCreateSession,
  loadComponentKeys,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { replaceRemoteBindings } from '../../src/persistence/src/session/repositories/remote-bindings.js';

const component = (name: string, source: string) => ({
  name,
  source,
  framework: 'react' as const,
  props: [],
  slots: [],
});

describe('loadComponentKeys', () => {
  it('lists every component of the session by id, export key and definition file', () => {
    const db = openPipelineDb(':memory:');
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      storeRawComponents(db, sessionId, [
        component('Button', 'src/forms/Button.tsx'),
        component('Button', 'src/nav/Button.tsx'),
        component('Card', 'src/Card.tsx'),
      ]);
      const ids = loadRawComponents(db, sessionId).map((row) => row.component_id);
      replaceRemoteBindings(db, sessionId, [], [], [{ componentId: ids[0]!, qualifier: 'Forms' }]);

      expect(loadComponentKeys(db, sessionId)).toEqual([
        { id: ids[0], key: 'FormsButton', file: 'src/forms/Button.tsx' },
        { id: ids[1], key: 'Button', file: 'src/nav/Button.tsx' },
        { id: ids[2], key: 'Card', file: 'src/Card.tsx' },
      ]);
    } finally {
      db.close();
    }
  });

  it('returns nothing for a session without components', () => {
    const db = openPipelineDb(':memory:');
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      expect(loadComponentKeys(db, sessionId)).toEqual([]);
    } finally {
      db.close();
    }
  });
});
