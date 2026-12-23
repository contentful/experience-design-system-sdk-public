import { temporaryEnvironment } from '../../../../../tools/test/temporary-environment.js';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getOrCreateSession,
  openPipelineDb,
  storeRawComponents,
} from '@contentful/experience-design-system-backend-pipeline';
import { loadScopeGate } from '../../../src/tui/import/steps/07-scope-gate/load.js';
import { ScopeGateScreen } from '../../../src/tui/import/steps/07-scope-gate/screen.js';

const component = (name: string, props: string[]) => ({
  name,
  source: `src/${name}.tsx`,
  framework: 'react' as const,
  props: props.map((prop) => ({ name: prop, type: 'object', required: false })),
  slots: [],
});

const candidates = (strategy: string) =>
  JSON.stringify({ candidateSetHash: 'h', candidates: [{ id: `${strategy}-id`, strategy }] });

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');
const paneRows = (frame: string, title: string) =>
  frame
    .slice(frame.indexOf(`│ ${title} `))
    .split('\n')
    .map((line) => line.replace(/^\s*│?\s?|\s*│\s*$/g, ''))
    .slice(1, 7);

describe('scope gate possible models', () => {
  const environment = temporaryEnvironment('scope-gate-models-', { EDS_PIPELINE_DB_PATH: 'pipeline.db' });
  beforeEach(async () => {
    await environment.open();
  });
  afterEach(async () => {
    cleanup();
    await environment.close();
  });

  const seed = (): string => {
    const db = openPipelineDb();
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      storeRawComponents(db, sessionId, [component('Badge', ['tone']), component('Card', ['meta', 'tags'])]);
      const store = db.prepare(
        'UPDATE raw_props SET representation_candidates_json = ? WHERE session_id = ? AND name = ?',
      );
      store.run(candidates('native'), sessionId, 'tone');
      store.run(candidates('component-model'), sessionId, 'meta');
      store.run(candidates('native'), sessionId, 'tags');
      return sessionId;
    } finally {
      db.close();
    }
  };

  it('lists the models stored for the focused component after where it is used and what it contains', async () => {
    const sessionId = seed();
    const loaded = loadScopeGate(sessionId);
    if (!loaded.ok) throw new Error(loaded.message);
    expect(loaded.components.map(({ name, models }) => ({ name, models }))).toEqual([
      { name: 'Badge', models: [] },
      { name: 'Card', models: [{ property: 'meta', name: 'Card.meta' }] },
    ]);

    const view = render(
      <ScopeGateScreen sessionId={sessionId} components={loaded.components} onConfirm={vi.fn()} onQuit={vi.fn()} />,
    );
    await settle();
    view.stdin.write('l');
    await settle();
    expect(stripAnsi(view.lastFrame() ?? '')).not.toContain('Possible models');
    view.stdin.write('\x1b[B');
    await settle();
    expect(paneRows(stripAnsi(view.lastFrame() ?? ''), 'Card')).toEqual([
      'Used in',
      '  Nothing uses it',
      'Contains',
      '  Nothing in its slots',
      'Possible models',
      '  Card.meta',
    ]);
  });
});
