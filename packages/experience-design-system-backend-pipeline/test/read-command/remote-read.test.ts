import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  getOrCreateSession,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { replaceRemoteEntities } from '../../src/persistence/src/session/repositories/remote-entities.js';
import { readCommand } from '../../src/source-evidence/indexed-evidence/read-command.js';
import type { FetchedContentfulEntities } from '../../src/steps/generation/src/types/existing-entities.js';

let root: string;
let dbPath: string;
let sessionId: string;
const ids: Record<string, string> = {};

function read(args: string[]): unknown {
  vi.stubEnv('EDS_PIPELINE_DB_PATH', dbPath);
  vi.stubEnv('EDS_SESSION_ID', sessionId);
  const output = readCommand(args);
  return output.stdout ? JSON.parse(output.stdout) : JSON.parse(output.stderr.split('\n')[0]!).error;
}

function write(sql: string, ...values: Array<string | number>): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(sql).run(...values);
  } finally {
    db.close();
  }
}

const bare = (id: string, name: string) => ({
  sys: { id, version: 1 },
  name,
  description: '',
  contentProperties: [],
  designProperties: [],
});

const space = {
  components: [
    {
      sys: { id: 'btn', version: 3 },
      name: 'Button',
      description: 'A button',
      contentProperties: [
        { id: 'label', name: 'Label', type: 'Symbol', required: true },
        { id: 'size', name: 'Size', type: 'Symbol', required: false, values: ['sm', 'md'] },
        { id: 'count', name: 'Count', type: 'Integer', required: false, values: [1, 3] },
        { id: 'href', name: 'Href', type: 'Symbol', required: false },
        { id: 'variant', name: 'Variant', type: 'Symbol', required: false },
      ],
      designProperties: [
        { id: 'tone', name: 'Tone', type: 'Symbol', allowedResources: [{ type: 'DesignToken', value: 'tok' }] },
      ],
      slots: [
        {
          id: 'children',
          name: 'Children',
          required: true,
          validations: [],
          allowedResources: [{ type: 'Contentful:Component', source: 'self', allowedTypes: ['lnk'] }],
        },
      ],
    },
    bare('lnk', 'Link'),
    bare('btn-group', 'Button Group'),
    bare('btns', 'Buttons'),
    bare('crd', 'Card'),
  ],
  tokens: [
    { sys: { id: 'tok' }, name: 'color.brand', type: 'Color' },
    { sys: { id: 'tok2' }, name: 'space.sm', type: 'Spacing' },
  ],
} as unknown as FetchedContentfulEntities;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'remote-read-'));
  dbPath = join(root, 'pipeline.db');
  const db = openPipelineDb(dbPath);
  sessionId = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  storeRawComponents(db, sessionId, [
    {
      name: 'Button',
      source: 'src/Button.tsx',
      framework: 'react',
      props: [
        { name: 'label', type: 'string', required: false, category: 'content' },
        { name: 'size', type: "'sm' | 'lg'", required: false, category: 'content', allowedValues: ['sm', 'lg'] },
        { name: 'count', type: '1 | 2', required: false, category: 'content', allowedValues: ['1', '2'] },
        { name: 'tone', type: 'string', required: false, category: 'content' },
        { name: 'icon', type: 'ReactNode', required: false, category: 'content' },
        { name: 'variant', type: "'a'", required: false, category: 'content', allowedValues: ['a'] },
      ],
      slots: [{ name: 'children', isDefault: true, allowedComponents: ['Badge', 'link'] }],
    },
    { name: 'Badge', source: 'src/Badge.tsx', framework: 'react', props: [], slots: [] },
    { name: 'link', source: 'src/link.tsx', framework: 'react', props: [], slots: [] },
  ]);
  for (const component of loadRawComponents(db, sessionId)) ids[component.name] = component.component_id;
  db.prepare("UPDATE raw_slots SET required = 0 WHERE session_id = ? AND name = 'children'").run(sessionId);
  db.prepare("INSERT INTO raw_tokens (session_id, path, type, value) VALUES (?, 'color.brand', 'color', '#000')").run(
    sessionId,
  );
  db.prepare("INSERT INTO raw_tokens (session_id, path, type, value) VALUES (?, 'font.body', 'fontFamily', 'x')").run(
    sessionId,
  );
  db.prepare(
    "INSERT INTO raw_prop_token_paths (session_id, component_id, prop_name, position, path) VALUES (?, ?, 'tone', 0, 'color.brand'), (?, ?, 'tone', 1, 'space.sm')",
  ).run(sessionId, ids.Button!, sessionId, ids.Button!);
  replaceRemoteEntities(db, sessionId, space);
  db.prepare(
    "INSERT INTO remote_bindings (session_id, component_id, remote_component_id, basis) VALUES (?, ?, 'remote:lnk', 'name')",
  ).run(sessionId, ids.link!);
  db.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

describe('remote reads', () => {
  it('pages space component names in fetch order', () => {
    expect(read(['remote_names', '1', '2'])).toEqual({
      total: 5,
      offset: 1,
      nextOffset: 3,
      entries: [
        { id: 'remote:lnk', name: 'Link' },
        { id: 'remote:btn-group', name: 'Button Group' },
      ],
    });
  });

  it('ranks likely matches, then shared words, then edits', () => {
    expect(read(['remote_similar', 'button', '3'])).toEqual({
      name: 'button',
      nameKey: 'button',
      entries: [
        { id: 'remote:btn', name: 'Button', edits: 0, sharedWords: 1 },
        { id: 'remote:btns', name: 'Buttons', edits: 0, sharedWords: 0 },
        { id: 'remote:btn-group', name: 'Button Group', edits: 5, sharedWords: 1 },
      ],
    });
    write(
      'UPDATE remote_components SET name = ?, name_key = ? WHERE session_id = ? AND component_id = ?',
      'Product Card',
      'productcard',
      sessionId,
      'remote:crd',
    );
    try {
      const { entries } = read(['remote_similar', 'Card']) as { entries: Array<{ name: string }> };
      expect(entries.map((entry) => entry.name).slice(0, 2)).toEqual(['Product Card', 'Link']);
    } finally {
      write(
        'UPDATE remote_components SET name = ?, name_key = ? WHERE session_id = ? AND component_id = ?',
        'Card',
        'card',
        sessionId,
        'remote:crd',
      );
    }
  });

  it('reads one space component by id or by name, with tokens and children named', () => {
    const byName = read(['remote', 'Button']);
    expect(read(['remote', 'remote:btn'])).toEqual(byName);
    expect(byName).toEqual({
      id: 'remote:btn',
      name: 'Button',
      description: 'A button',
      version: 3,
      props: [
        { category: 'content', id: 'label', name: 'Label', type: 'Symbol', required: true },
        { category: 'content', id: 'size', name: 'Size', type: 'Symbol', required: false, allowedValues: ['sm', 'md'] },
        { category: 'content', id: 'count', name: 'Count', type: 'Integer', required: false, allowedValues: [1, 3] },
        { category: 'content', id: 'href', name: 'Href', type: 'Symbol', required: false },
        { category: 'content', id: 'variant', name: 'Variant', type: 'Symbol', required: false },
        {
          category: 'design',
          id: 'tone',
          name: 'Tone',
          type: 'Symbol',
          tokens: [{ id: 'remote:tok', name: 'color.brand' }],
        },
      ],
      slots: [
        {
          id: 'children',
          name: 'Children',
          required: true,
          validations: [],
          children: [{ id: 'remote:lnk', name: 'Link' }],
        },
      ],
    });
  });

  it('names the space component a discovered component is bound to', () => {
    expect(read(['component', ids.link!])).toMatchObject({ id: ids.link, remote: 'remote:lnk' });
    expect(read(['component', ids.Button!])).not.toHaveProperty('remote');
  });

  it('answers unknown and ambiguous keys with the candidates', () => {
    expect(read(['remote', 'remote:btx'])).toContain(
      'Unknown space component: remote:btx. Closest: remote:btn (Button)',
    );
    expect(read(['remote', 'Lnk'])).toContain('Unknown space component: Lnk. Closest: remote:lnk (Link)');
    expect(read(['remote', 'BUTTON'])).toContain(
      'Ambiguous space component name: BUTTON. Matches: remote:btn (Button), remote:btns (Buttons)',
    );
    expect(read(['remote_diff', 'nope', 'remote:btn'])).toContain('Unknown component id: nope');
    expect(read(['remote_diff', ids.Button!, 'remote:nope'])).toContain('Unknown space component: remote:nope');
  });

  it('diffs a discovered component against a space component', () => {
    expect(read(['remote_diff', ids.Button!, 'remote:btn'])).toEqual({
      componentId: ids.Button,
      remoteId: 'remote:btn',
      props: {
        added: [{ key: 'icon', type: 'ReactNode', category: 'content', required: false }],
        removed: [{ key: 'href', type: 'Symbol', category: 'content', required: false }],
        matched: [
          {
            key: 'label',
            type: { proposed: 'string', current: 'Symbol' },
            required: { proposed: false, current: true },
          },
          {
            key: 'size',
            type: { proposed: "'sm' | 'lg'", current: 'Symbol' },
            allowedValues: { added: ['lg'], removed: ['md'] },
          },
          {
            key: 'count',
            type: { proposed: '1 | 2', current: 'Integer' },
            allowedValues: { added: ['2'], removed: [3] },
          },
          {
            key: 'tone',
            type: { proposed: 'string', current: 'Symbol' },
            category: { proposed: 'content', current: 'design' },
            tokens: { added: [{ id: 'remote:tok2', name: 'space.sm' }], removed: [] },
          },
          {
            key: 'variant',
            type: { proposed: "'a'", current: 'Symbol' },
            allowedValues: { added: ['a'], removed: [] },
          },
        ],
      },
      slots: {
        added: [],
        removed: [],
        matched: [{ key: 'children', children: { added: [{ id: ids.Badge, name: 'Badge' }], removed: [] } }],
      },
    });
  });

  it('states slot requiredness only once the component is generated', () => {
    write(
      "UPDATE raw_components SET status = 'generated' WHERE session_id = ? AND component_id = ?",
      sessionId,
      ids.Button!,
    );
    try {
      const diff = read(['remote_diff', ids.Button!, 'remote:btn']) as { slots: { matched: unknown[] } };
      expect(diff.slots.matched).toEqual([
        {
          key: 'children',
          required: { proposed: false, current: true },
          children: { added: [{ id: ids.Badge, name: 'Badge' }], removed: [] },
        },
      ]);
    } finally {
      write(
        "UPDATE raw_components SET status = 'extracted' WHERE session_id = ? AND component_id = ?",
        sessionId,
        ids.Button!,
      );
    }
  });

  it('pages tokens deduped by name across both sides', () => {
    expect(read(['tokens'])).toEqual({
      total: 3,
      offset: 0,
      nextOffset: null,
      entries: [
        {
          name: 'color.brand',
          discovered: { type: 'color', value: '#000' },
          remote: [{ id: 'remote:tok', type: 'Color' }],
        },
        { name: 'font.body', discovered: { type: 'fontFamily', value: 'x' } },
        { name: 'space.sm', remote: [{ id: 'remote:tok2', type: 'Spacing' }] },
      ],
    });
  });
});
