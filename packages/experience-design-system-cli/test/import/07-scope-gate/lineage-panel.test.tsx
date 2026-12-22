import { temporaryEnvironment } from '../../../../../tools/test/temporary-environment.js';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getOrCreateSession,
  openPipelineDb,
  replaceRemoteEntities,
  storeRawComponents,
} from '@contentful/experience-design-system-backend-pipeline';
import { loadScopeGate } from '../../../src/tui/import/steps/07-scope-gate/load.js';
import { ScopeGateScreen } from '../../../src/tui/import/steps/07-scope-gate/screen.js';

type Slot = { name: string; allowedComponents?: string[] };

const component = (name: string, slots: Slot[] = [], source = `src/${name}.tsx`) => ({
  name,
  source,
  framework: 'react' as const,
  props: [],
  slots: slots.map((s) => ({ name: s.name, isDefault: false, allowedComponents: s.allowedComponents ?? [] })),
});

const space = {
  components: [
    { sys: { id: 'hero', version: 1 }, name: 'Hero', description: '', contentProperties: [], designProperties: [] },
  ],
  tokens: [],
} as unknown as Parameters<typeof replaceRemoteEntities>[2];

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

describe('scope gate lineage pane', () => {
  const environment = temporaryEnvironment('scope-gate-lineage-', { EDS_PIPELINE_DB_PATH: 'pipeline.db' });
  beforeEach(async () => {
    await environment.open();
  });
  afterEach(async () => {
    cleanup();
    await environment.close();
  });

  const seed = (components: ReturnType<typeof component>[], spaceChildOf?: string): string => {
    const db = openPipelineDb();
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      replaceRemoteEntities(db, sessionId, space);
      storeRawComponents(db, sessionId, components);
      if (spaceChildOf)
        db.prepare(
          `INSERT INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by)
           SELECT session_id, component_id, 'slot', 'body', 'remote:hero', 'generate' FROM raw_components
           WHERE session_id = ? AND name = ?`,
        ).run(sessionId, spaceChildOf);
      return sessionId;
    } finally {
      db.close();
    }
  };

  const open = async (sessionId: string) => {
    const loaded = loadScopeGate(sessionId);
    if (!loaded.ok) throw new Error(loaded.message);
    const onQuit = vi.fn();
    const view = render(
      <ScopeGateScreen sessionId={sessionId} components={loaded.components} onConfirm={vi.fn()} onQuit={onQuit} />,
    );
    const frame = () => stripAnsi(view.lastFrame() ?? '');
    const press = async (key: string) => {
      view.stdin.write(key);
      await settle();
    };
    const focus = async (title: string) => {
      for (let i = 0; i < loaded.components.length * 2 && !frame().includes(`Lineage · ${title} `); i++)
        await press('\x1b[B');
      expect(frame()).toContain(`Lineage · ${title} `);
    };
    await settle();
    return { frame, press, focus, onQuit };
  };

  it('opens on l, shows parents and children of the focused row, marks cycles and space components', async () => {
    const sessionId = seed(
      [
        component('Page', [{ name: 'children', allowedComponents: ['Card'] }]),
        component('Card', [{ name: 'body', allowedComponents: ['Item'] }]),
        component('Item', [{ name: 'children', allowedComponents: ['Card'] }]),
      ],
      'Card',
    );
    const { frame, press, focus, onQuit } = await open(sessionId);
    expect(frame()).not.toContain('Lineage ·');

    await press('l');
    await focus('Card');
    const pane = frame().slice(frame().indexOf('Lineage · Card'));
    const rows = pane
      .split('\n')
      .map((line) => line.replace(/^\s*│?\s?|\s*│\s*$/g, ''))
      .slice(1, 9);
    expect(rows).toEqual([
      'Used in',
      '  Item › children',
      '    Card › body ↻ cycle',
      '  Page › children',
      'Contains',
      '  body › Hero (space component)',
      '  body › Item',
      '    children › Card ↻ cycle',
    ]);

    await focus('Page');
    const pagePane = frame().slice(frame().indexOf('Lineage · Page'));
    expect(pagePane).toContain('Nothing uses it');
    expect(pagePane).toMatch(/children › Card\s*│\s*│\s+body › Hero \(space component\)/);

    await press('\x1b');
    expect(frame()).not.toContain('Lineage ·');
    expect(onQuit).not.toHaveBeenCalled();
    await press('l');
    expect(frame()).toContain('Lineage · Page ');
    await press('l');
    expect(frame()).not.toContain('Lineage ·');
  });

  it('tells same-name rows apart by their path', async () => {
    const sessionId = seed([
      component('Form', [{ name: 'actions', allowedComponents: ['Button'] }]),
      component('Button', [], 'src/forms/Button.tsx'),
      component('Button', [], 'src/nav/Button.tsx'),
    ]);
    const { frame, press, focus } = await open(sessionId);
    await press('l');
    await focus('Button (src/forms/Button.tsx)');
    expect(frame()).toContain('Form › actions');
  });

  it('says so when the session cannot be read', async () => {
    const sessionId = seed([component('Card')]);
    const loaded = loadScopeGate(sessionId);
    if (!loaded.ok) throw new Error(loaded.message);
    const view = render(
      <ScopeGateScreen sessionId="gone" components={loaded.components} onConfirm={vi.fn()} onQuit={vi.fn()} />,
    );
    await settle();
    view.stdin.write('l');
    await settle();
    expect(stripAnsi(view.lastFrame() ?? '')).toContain('Lineage unavailable: Unknown session: gone');
  });
});
