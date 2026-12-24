import { describe, expect, it } from 'vitest';
import {
  getOrCreateSession,
  openPipelineDb,
  storeCDFComponents,
} from '../../../src/persistence/src/session/repositories/db.js';
import { loadRawDefaults } from '../../../src/steps/generation/src/helpers/map-tokens/load-raw-defaults.js';

describe('loadRawDefaults', () => {
  it('leaves out cleared and empty token defaults', () => {
    const db = openPipelineDb(':memory:');
    const { sessionId } = getOrCreateSession(db, undefined, undefined, { command: 'generate components' });
    const color = { $type: 'token', $category: 'design' };
    storeCDFComponents(db, sessionId, [
      {
        componentId: 'button',
        key: 'Button',
        entry: { $type: 'component', $properties: { brand: color, cleared: color, unset: color } } as never,
      },
    ]);
    const setDefault = db.prepare(
      "UPDATE raw_props SET default_value = ? WHERE session_id = ? AND component_id = 'button' AND name = ?",
    );
    setDefault.run('color.brand', sessionId, 'brand');
    setDefault.run('null', sessionId, 'cleared');
    setDefault.run('undefined', sessionId, 'unset');
    expect(loadRawDefaults(db, sessionId)).toEqual([{ default_reference: 'color.brand', cdf_token_kind: null }]);
    db.close();
  });
});
