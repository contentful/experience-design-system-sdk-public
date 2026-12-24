import { temporaryEnvironment } from '../../../../../tools/test/temporary-environment.js';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as pipeline from '@contentful/experience-design-system-backend-pipeline';
import {
  getOrCreateSession,
  openPipelineDb,
  replaceRemoteEntities,
  storeRawComponents,
} from '@contentful/experience-design-system-backend-pipeline';
import { loadScopeGate } from '../../../src/tui/import/steps/07-scope-gate/load.js';
import { ScopeGateScreen } from '../../../src/tui/import/steps/07-scope-gate/screen.js';
import { resolveKey, type GateContext } from '../../../src/tui/import/steps/07-scope-gate/keymap.js';

const readers = vi.hoisted(() => ({ opened: 0, closed: 0 }));

vi.mock('@contentful/experience-design-system-backend-pipeline', async (importOriginal) => {
  const actual = await importOriginal<typeof pipeline>();
  return {
    ...actual,
    openComponentTreeReader: (...args: Parameters<typeof actual.openComponentTreeReader>) => {
      const reader = actual.openComponentTreeReader(...args);
      readers.opened++;
      return {
        ...reader,
        close: () => {
          readers.closed++;
          reader.close();
        },
      };
    },
  };
});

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

const titleOf = (frame: string) => /│ (.+?)\s*│\n\s*│ Used in\s/.exec(frame)?.[1];
const paneOpen = (frame: string) => frame.includes('│ [l/Esc] close');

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

  const open = async (sessionId: string, rows = 40) => {
    const loaded = loadScopeGate(sessionId);
    if (!loaded.ok) throw new Error(loaded.message);
    const onQuit = vi.fn();
    const view = render(
      <ScopeGateScreen sessionId={sessionId} components={loaded.components} onConfirm={vi.fn()} onQuit={onQuit} />,
    );
    Object.assign(view.stdout, { rows });
    view.stdout.emit('resize');
    const frame = () => stripAnsi(view.lastFrame() ?? '');
    const paneTitle = () => titleOf(frame());
    const press = async (key: string) => {
      view.stdin.write(key);
      await settle();
    };
    const focus = async (title: string) => {
      for (let i = 0; i < loaded.components.length * 2 && paneTitle() !== title; i++) await press('\x1b[B');
      expect(paneTitle()).toBe(title);
    };
    await settle();
    return { frame, press, focus, onQuit, view };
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
    expect(paneOpen(frame())).toBe(false);

    await press('l');
    await focus('Card');
    const pane = frame().slice(frame().indexOf('│ Card '));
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
    const pagePane = frame().slice(frame().indexOf('│ Page '));
    expect(pagePane).toContain('Nothing uses it');
    expect(pagePane).toMatch(/children › Card\s*│\s*│\s+body › Hero \(space component\)/);

    await press('\x1b');
    expect(paneOpen(frame())).toBe(false);
    expect(onQuit).not.toHaveBeenCalled();
    await press('l');
    expect(titleOf(frame())).toBe('Page');
    await press('l');
    expect(paneOpen(frame())).toBe(false);
  });

  it('closes the reader when the pane closes and when the screen unmounts', async () => {
    const sessionId = seed([component('Card')]);
    const { press, view } = await open(sessionId);
    readers.opened = 0;
    readers.closed = 0;
    await press('l');
    expect(readers).toEqual({ opened: 1, closed: 0 });
    await press('l');
    expect(readers).toEqual({ opened: 1, closed: 1 });
    await press('l');
    view.unmount();
    await settle();
    expect(readers).toEqual({ opened: 2, closed: 2 });
  });

  it('keeps the focused row in the list when the pane opens on a low row', async () => {
    const names = Array.from({ length: 30 }, (_, i) => `Part${String(i).padStart(2, '0')}`);
    const { frame, press } = await open(seed(names.map((name) => component(name))));
    for (let i = 0; i < 20; i++) await press('\x1b[B');
    expect(frame()).toContain('❯  [ ]     Part20');
    await press('l');
    expect(frame()).toContain('❯  [ ]     Part20');
    expect(titleOf(frame())).toBe('Part20');
    await press('l');
    expect(frame()).toContain('❯  [ ]     Part20');
  });

  it('sizes the pane to the terminal and shows a hint when there is no room', async () => {
    const sessionId = seed([component('Page', [{ name: 'children', allowedComponents: ['Card'] }]), component('Card')]);
    const tall = await open(sessionId, 34);
    await tall.press('l');
    expect(titleOf(tall.frame())).toBe('Page');
    expect(tall.frame().split('\n').length).toBeLessThanOrEqual(34);
    cleanup();

    const short = await open(sessionId, 30);
    readers.opened = 0;
    await short.press('l');
    expect(short.frame()).toContain("Terminal too short to show where it's used");
    expect(paneOpen(short.frame())).toBe(false);
    expect(short.frame().split('\n').length).toBeLessThanOrEqual(30);
    expect(readers.opened).toBe(0);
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
    expect(stripAnsi(view.lastFrame() ?? '')).toContain('Unavailable: Unknown session: gone');
  });
});

describe('scope gate Esc with the lineage pane open', () => {
  const ctx: GateContext = {
    focusedColumn: 'main',
    singleColumn: true,
    hasCycles: false,
    hasFlagReasons: false,
    jumpFilterActive: true,
    searchActive: true,
    focusedListEmpty: false,
    lineageOpen: true,
  };

  it('closes the pane before it clears a jump filter or search', () => {
    expect(resolveKey('main', { input: '', escape: true }, ctx)).toEqual({ type: 'toggle-lineage' });
    expect(resolveKey('main', { input: '', escape: true }, { ...ctx, lineageOpen: false })).toEqual({
      type: 'clear-jump-filter',
    });
    expect(
      resolveKey('main', { input: '', escape: true }, { ...ctx, lineageOpen: false, jumpFilterActive: false }),
    ).toEqual({ type: 'clear-search' });
  });

  it('leaves l to the search text while searching', () => {
    expect(resolveKey('search', { input: 'l' }, ctx)).toEqual({ type: 'search-input' });
  });
});
