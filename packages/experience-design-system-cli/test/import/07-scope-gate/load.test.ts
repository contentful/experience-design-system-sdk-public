import { temporaryEnvironment } from '../../../../../tools/test/temporary-environment.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getOrCreateSession,
  openPipelineDb,
  storeRawComponents,
} from '@contentful/experience-design-system-backend-pipeline';
import { loadScopeGate } from '../../../src/tui/import/steps/07-scope-gate/load.js';

const component = (name: string, slots: Array<{ name: string; allowedComponents?: string[] }> = []) => ({
  name,
  source: `src/${name}.tsx`,
  framework: 'react' as const,
  props: [],
  slots: slots.map((s) => ({
    name: s.name,
    isDefault: false,
    ...(s.allowedComponents ? { allowedComponents: s.allowedComponents } : {}),
  })),
});

describe('loadScopeGate', () => {
  let dir: string;

  const seed = (components: ReturnType<typeof component>[]): string => {
    const db = openPipelineDb();
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      storeRawComponents(db, sessionId, components);
      return sessionId;
    } finally {
      db.close();
    }
  };

  const environment = temporaryEnvironment('scope-gate-load-', { EDS_PIPELINE_DB_PATH: 'pipeline.db' });
  beforeEach(async () => {
    dir = await environment.open();
  });
  afterEach(async () => {
    await environment.close();
  });

  it('includes what each component allows in its slots', () => {
    const sessionId = seed([
      component('Card', [{ name: 'children', allowedComponents: ['Button'] }]),
      component('Button'),
    ]);
    const result = loadScopeGate(sessionId);
    const card = result.ok ? result.components.find((c) => c.name === 'Card') : undefined;
    const button = result.ok ? result.components.find((c) => c.name === 'Button') : undefined;
    expect(card?.slots).toEqual([{ name: 'children', allowedComponentIds: [button?.componentId] }]);
  });

  it('says so when the session has no components, instead of an empty gate', () => {
    seed([component('Button')]);
    const result = loadScopeGate('no-such-session');
    expect(result).toEqual({ ok: false, message: expect.stringContaining('No components found') });
  });

  it('returns the failure as a result when the database cannot be read', async () => {
    // a plain file where a directory is needed, so the database can be neither created nor opened
    await writeFile(join(dir, 'not-a-dir'), 'x');
    process.env.EDS_PIPELINE_DB_PATH = join(dir, 'not-a-dir', 'pipeline.db');
    const result = loadScopeGate('any-session');
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toContain('Could not read the extracted components');
  });
});
