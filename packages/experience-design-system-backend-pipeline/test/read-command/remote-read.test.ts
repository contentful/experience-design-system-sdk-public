import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import {
  getOrCreateSession,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { replaceRemoteEntities } from '../../src/persistence/src/session/repositories/remote-entities.js';
import { RemoteReader } from '../../src/source-evidence/indexed-evidence/remote-reader.js';
import type { FetchedContentfulEntities } from '../../src/steps/generation/src/types/existing-entities.js';

let db: DatabaseSync;
let reader: RemoteReader;
let buttonId: string;

const space = {
  components: [
    {
      sys: { id: 'btn', version: 3 },
      name: 'Button',
      description: 'A button',
      contentProperties: [
        { id: 'label', name: 'Label', type: 'Symbol', required: true },
        { id: 'size', name: 'Size', type: 'Symbol', required: false, values: ['sm', 'md'] },
        { id: 'href', name: 'Href', type: 'Symbol', required: false },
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
    { sys: { id: 'lnk', version: 1 }, name: 'Link', description: '', contentProperties: [], designProperties: [] },
    {
      sys: { id: 'btn-group', version: 1 },
      name: 'Button Group',
      description: '',
      contentProperties: [],
      designProperties: [],
    },
    { sys: { id: 'btns', version: 1 }, name: 'Buttons', description: '', contentProperties: [], designProperties: [] },
  ],
  tokens: [
    { sys: { id: 'tok' }, name: 'color.brand', type: 'Color' },
    { sys: { id: 'tok2' }, name: 'space.sm', type: 'Spacing' },
  ],
} as unknown as FetchedContentfulEntities;

beforeAll(() => {
  db = openPipelineDb(':memory:');
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  storeRawComponents(db, sessionId, [
    {
      name: 'Button',
      source: 'src/Button.tsx',
      framework: 'react',
      props: [
        { name: 'label', type: 'string', required: false, category: 'content' },
        { name: 'size', type: "'sm' | 'lg'", required: false, category: 'content', allowedValues: ['sm', 'lg'] },
        { name: 'tone', type: 'string', required: false, category: 'content' },
        { name: 'icon', type: 'ReactNode', required: false, category: 'content' },
      ],
      slots: [{ name: 'children', isDefault: true, allowedComponents: ['Badge'] }],
    },
    { name: 'Badge', source: 'src/Badge.tsx', framework: 'react', props: [], slots: [] },
  ]);
  db.prepare("UPDATE raw_slots SET required = 0 WHERE session_id = ? AND name = 'children'").run(sessionId);
  db.prepare("INSERT INTO raw_tokens (session_id, path, type, value) VALUES (?, 'color.brand', 'color', '#000')").run(
    sessionId,
  );
  db.prepare("INSERT INTO raw_tokens (session_id, path, type, value) VALUES (?, 'font.body', 'fontFamily', 'x')").run(
    sessionId,
  );
  replaceRemoteEntities(db, sessionId, space);
  buttonId = loadRawComponents(db, sessionId).find((component) => component.name === 'Button')!.component_id;
  reader = new RemoteReader(db, sessionId, (id) => new Error(`Unknown component id: ${id}`));
});
afterAll(() => db.close());

describe('remote reads', () => {
  it('pages space component names in fetch order', () => {
    expect(reader.names(1, 2)).toEqual({
      total: 4,
      offset: 1,
      nextOffset: 3,
      entries: [
        { id: 'remote:lnk', name: 'Link' },
        { id: 'remote:btn-group', name: 'Button Group' },
      ],
    });
  });

  it('ranks similar names by edits, then shared words', () => {
    expect(reader.similar('button', 3)).toEqual({
      name: 'button',
      nameKey: 'button',
      entries: [
        { id: 'remote:btn', name: 'Button', edits: 0, sharedWords: 1 },
        { id: 'remote:btns', name: 'Buttons', edits: 0, sharedWords: 0 },
        { id: 'remote:btn-group', name: 'Button Group', edits: 5, sharedWords: 1 },
      ],
    });
  });

  it('reads one space component by id or by name', () => {
    const byName = reader.component('Button');
    expect(reader.component('remote:btn')).toEqual(byName);
    expect(byName).toEqual({
      id: 'remote:btn',
      name: 'Button',
      description: 'A button',
      version: 3,
      props: [
        { category: 'content', id: 'label', name: 'Label', type: 'Symbol', required: true },
        { category: 'content', id: 'size', name: 'Size', type: 'Symbol', required: false, allowedValues: ['sm', 'md'] },
        { category: 'content', id: 'href', name: 'Href', type: 'Symbol', required: false },
        { category: 'design', id: 'tone', name: 'Tone', type: 'Symbol', allowedValues: ['tok'] },
      ],
      slots: [{ id: 'children', name: 'Children', required: true, validations: [], children: ['Link'] }],
    });
  });

  it('answers unknown and ambiguous keys with the candidates', () => {
    expect(() => reader.component('remote:btx')).toThrow(
      'Unknown space component: remote:btx. Closest: remote:btn (Button)',
    );
    expect(() => reader.component('Lnk')).toThrow('Unknown space component: Lnk. Closest: remote:lnk (Link)');
    expect(() => reader.diff('nope', 'remote:btn')).toThrow('Unknown component id: nope');
  });

  it('diffs a discovered component against a space component', () => {
    expect(reader.diff(buttonId, 'remote:btn')).toEqual({
      componentId: buttonId,
      remoteId: 'remote:btn',
      props: {
        added: [{ key: 'icon', type: 'ReactNode', category: 'content', required: false, allowedValues: [] }],
        removed: [{ key: 'href', type: 'Symbol', category: 'content', required: false, allowedValues: [] }],
        matched: [
          {
            key: 'label',
            type: { discovered: 'string', remote: 'Symbol' },
            required: { discovered: false, remote: true },
          },
          {
            key: 'size',
            type: { discovered: "'sm' | 'lg'", remote: 'Symbol' },
            allowedValues: { added: ['lg'], removed: ['md'] },
          },
          {
            key: 'tone',
            type: { discovered: 'string', remote: 'Symbol' },
            category: { discovered: 'content', remote: 'design' },
            allowedValues: { added: [], removed: ['tok'] },
          },
        ],
      },
      slots: {
        added: [],
        removed: [],
        changed: [
          {
            key: 'children',
            required: { discovered: false, remote: true },
            children: { added: ['Badge'], removed: ['Link'] },
          },
        ],
      },
    });
  });

  it('pages tokens deduped by name across both sides', () => {
    expect(reader.tokens(0, 10)).toEqual({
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
