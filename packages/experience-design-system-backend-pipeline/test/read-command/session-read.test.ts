import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { captureComposeAndPublishExtractionSource } from '../../src/steps/extraction/source-evidence/capture-compose-and-publish.js';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import { prepareSlotLinkWrite } from '../../src/persistence/src/session/repositories/component-links.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { extractReactComponents } from '../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { readCommand } from '../../src/source-evidence/indexed-evidence/read-command.js';
import { openComponentTreeReader } from '../../src/source-evidence/indexed-evidence/session-reader.js';
import type { ToolCall } from '../../src/agents/types/tool-calls.js';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
let root: string;
let dbPath: string;
let sessionId: string;
const file = (name: string) => join(root, name);
const id = (name: string) => deriveComponentId(name, file(`${name}.tsx`));

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'session-read-')));
  writeFileSync(
    file('Item.tsx'),
    'export interface ItemProps { label: string }\nexport function Item(props: ItemProps) { return <span>{props.label}</span>; }',
  );
  writeFileSync(
    file('Card.tsx'),
    [
      "import { Tag } from 'external-lib';",
      "import { gone } from './missing';",
      "import { Item } from './Item';",
      "export interface CardProps { tone: 'loud' | 'quiet'; children?: React.ReactNode }",
      'export function Card({ tone, children }: CardProps) {',
      '  return <div data-tone={tone} data-gone={gone}><Tag /><Item label="x" />{children}</div>;',
      '}',
    ].join('\n'),
  );
  writeFileSync(
    file('Page.tsx'),
    'import { Card } from \'./Card\';\nexport function Page() { return <Card tone="loud">hi</Card>; }',
  );
  writeFileSync(file('tsconfig.json'), JSON.stringify({ compilerOptions: { jsx: 'preserve' } }));
  const filePaths = ['Item.tsx', 'Card.tsx', 'Page.tsx'].map(file);
  const extraction = await extractReactComponents(filePaths, undefined, { projectRoot: root, evidenceFilePaths: [] });
  const home = join(root, 'home');
  mkdirSync(home);
  dbPath = join(home, 'pipeline.db');
  const db = session.openPipelineDb(dbPath);
  sessionId = session.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  const stepId = session.createStep(db, sessionId, 'analyze extract', {});
  const { components } = extraction;
  session.storeRawComponents(db, sessionId, components);
  await captureComposeAndPublishExtractionSource(
    db,
    {
      sessionId,
      stepId,
      components,
      captureRequest: {
        projectRoot: root,
        filePaths,
        evidenceFilePaths: [],
        inventory: extraction.sourceInventory,
        compilerSources: extraction.compilerSources,
        components: components.map((component) => ({
          componentId: deriveComponentId(component.name, component.source),
          name: component.name,
          sourcePath: component.sourcePath,
        })),
      },
      extractionDiagnostics: extraction.extractionDiagnostics,
    },
    {},
  );
  db.prepare('DELETE FROM component_links WHERE session_id = ?').run(sessionId);
  const link = prepareSlotLinkWrite(db);
  link(sessionId, id('Page'), 'children', id('Card'), 'host');
  link(sessionId, id('Card'), 'children', id('Item'), 'host');
  db.close();
}, 60000);
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

function read(args: string[], callId?: string) {
  vi.stubEnv('EDS_PIPELINE_DB_PATH', dbPath);
  vi.stubEnv('EDS_SESSION_ID', sessionId);
  vi.stubEnv('EDS_AGENT_CALL_ID', callId ?? '');
  const output = readCommand(args);
  return { ...output, json: output.stdout ? JSON.parse(output.stdout) : JSON.parse(output.stderr.split('\n')[0]!) };
}

function withLinks<T>(rows: Array<[string, string]>, run: () => T): T {
  const db = new DatabaseSync(dbPath);
  const insert = db.prepare(
    "INSERT INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by) VALUES (?, ?, 'slot', 'extra', ?, 'host')",
  );
  for (const [parent, child] of rows) insert.run(sessionId, id(parent), id(child));
  try {
    return run();
  } finally {
    db.prepare("DELETE FROM component_links WHERE session_id = ? AND slot_name = 'extra'").run(sessionId);
    db.close();
  }
}

function withGraph<T>(nodes: string[], links: Array<[string, string, string]>, run: () => T): T {
  const db = new DatabaseSync(dbPath);
  const node = db.prepare('INSERT INTO components (session_id, component_id) VALUES (?, ?)');
  const link = db.prepare(
    "INSERT INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by) VALUES (?, ?, 'slot', ?, ?, 'host')",
  );
  for (const name of nodes) node.run(sessionId, name);
  for (const [parent, slot, child] of links) link.run(sessionId, parent, slot, child);
  try {
    return run();
  } finally {
    const remove = db.prepare('DELETE FROM components WHERE session_id = ? AND component_id = ?');
    for (const name of nodes) remove.run(sessionId, name);
    db.close();
  }
}

function contents(except: string) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
      name: string;
    }>;
    return tables
      .filter(({ name }) => name !== except)
      .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]);
  } finally {
    db.close();
  }
}

describe('reading a component by id', () => {
  it('returns the stored row, props with allowed values, slots, child links and the definition pointer', () => {
    const { json, exitCode } = read(['component', id('Card')]);
    expect(exitCode).toBe(0);
    expect(json).toMatchObject({ id: id('Card'), origin: 'local', name: 'Card', framework: 'react' });
    expect(json.props.map((prop: { name: string }) => prop.name)).toContain('tone');
    expect(Object.keys(json)).not.toEqual(expect.arrayContaining(['cdfSchema']));
    expect(json).not.toHaveProperty('extractedAt');
    expect(json.slots.length).toBeGreaterThan(0);
    for (const slot of json.slots) expect(slot).not.toHaveProperty('required');
    expect(json.links).toEqual([
      { kind: 'slot', slotName: 'children', childId: id('Item'), decidedBy: 'host', childName: 'Item' },
    ]);
    expect(json.definition).toMatchObject({
      path: file('Card.tsx'),
      pointer: expect.stringMatching(/^@[a-f0-9]{64}$/),
    });
    expect(read(['read', json.definition.pointer]).json).toMatchObject({ captured: expect.anything() });
  });

  it('returns the closest ids for an unknown id', () => {
    const typo = id('Card').slice(0, -1) + (id('Card').endsWith('0') ? '1' : '0');
    const { json, exitCode, stdout } = read(['component', typo]);
    expect([exitCode, stdout]).toEqual([1, '']);
    expect(json.error).toContain(`Unknown component id: ${typo}. Closest: ${id('Card')} (Card)`);
    expect(read(['tree', 'nope']).json.error).toContain('Unknown component id: nope');
    expect(read(['signals', 'nope']).json.error).toContain('Unknown component id: nope');
  });

  it('names the valid operations for an unknown operation', () => {
    expect(read(['components', id('Card')]).json.error).toBe(
      'Expected component, signals, tree, findings, files, file, remote_names, remote_similar, remote, remote_diff, tokens, read, exact, list, source, candidates, model, component_stories, prop_evidence, read_location, find_symbol, imports, importers, component_usages or omissions',
    );
  });
});

describe('signals by id', () => {
  it('returns component signals and the signals of the files the component owns, with readable pointers', () => {
    const { json } = read(['signals', id('Card')]);
    const categories = json.entries.map((entry: { category: string }) => entry.category);
    expect(categories).toContain('rejected-call');
    expect(json.entries).toContainEqual(
      expect.objectContaining({ category: 'import-unresolved', path: file('Card.tsx') }),
    );
    expect(json.total).toBe(json.entries.length);
    const rejected = json.entries.find((entry: { category: string }) => entry.category === 'rejected-call');
    expect(rejected.pointer).toMatch(/^@[a-f0-9]{64}$/);
    expect(read(['exact', rejected.pointer]).json).toMatchObject({
      kind: 'jsx',
      expression: '<Tag />',
      location: expect.objectContaining({ canonicalPath: file('Card.tsx') }),
    });
  });

  it('leaves out the signals of files that only use the component', () => {
    const paths = read(['signals', id('Item')]).json.entries.map((entry: { path?: string }) => entry.path);
    expect(paths).not.toContain(file('Card.tsx'));
    expect(read(['files', id('Item')]).json.entries.map((entry: { path: string }) => entry.path)).toContain(
      file('Card.tsx'),
    );
  });

  it('filters by category and pages with a next offset', () => {
    const all = read(['signals', id('Card')]).json;
    const filtered = read(['signals', id('Card'), '--category', 'import-unresolved']).json;
    expect(filtered.entries.map((entry: { category: string }) => entry.category)).toEqual(['import-unresolved']);
    const first = read(['signals', id('Card'), '0', '1']).json;
    expect(first).toMatchObject({ total: all.total, offset: 0, nextOffset: 1, entries: [all.entries[0]] });
    const second = read(['signals', id('Card'), '--offset', '1', '--limit', '1']).json;
    expect(second.entries).toEqual([all.entries[1]]);
  });
});

describe('files and file', () => {
  it('lists the captured files of a component with its roles', () => {
    const { json } = read(['files', id('Card')]);
    expect(json.entries).toContainEqual(
      expect.objectContaining({ path: file('Card.tsx'), roles: expect.arrayContaining(['definition']) }),
    );
    const paged = read(['files', id('Card'), '0', '1']).json;
    expect(paged).toMatchObject({ total: json.total, entries: [json.entries[0]] });
  });

  it('lists the components in a file with the file and its signals', () => {
    const { json } = read(['file', file('Card.tsx')]);
    expect(json.file).toMatchObject({ path: file('Card.tsx'), pointer: expect.stringMatching(/^@/) });
    expect(json.owners.entries).toContainEqual(expect.objectContaining({ componentId: id('Card'), name: 'Card' }));
    expect(json.signals.map((signal: { category: string }) => signal.category)).toContain('import-unresolved');
  });

  it('returns the closest paths for an unknown path', () => {
    expect(read(['file', file('Crad.tsx')]).json.error).toContain(`Closest: ${file('Card.tsx')}`);
  });
});

describe('tree', () => {
  it('returns the whole lineage both ways in one call with open signal counts', () => {
    const { json } = read(['tree', id('Card'), '--both']);
    expect(json.down).toEqual([{ depth: 1, parent: id('Card'), kind: 'slot', slot: 'children', child: id('Item') }]);
    expect(json.up).toEqual([{ depth: 1, parent: id('Page'), kind: 'slot', slot: 'children', child: id('Card') }]);
    expect(Object.keys(json.nodes).sort()).toEqual([id('Card'), id('Item'), id('Page')].sort());
    expect(json.nodes[id('Card')]).toMatchObject({ name: 'Card', openSignals: expect.any(Number) });
    expect(json.nodes[id('Card')].openSignals).toBeGreaterThan(0);
  });

  it('gives the same tree in process, without logging the read', () => {
    const count = () => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return Number((db.prepare('SELECT count(*) AS n FROM agent_reads').get() as { n: number }).n);
      } finally {
        db.close();
      }
    };
    const before = count();
    const reader = openComponentTreeReader(dbPath, sessionId);
    try {
      expect(reader.tree(id('Card'))).toEqual(read(['tree', id('Card'), '--both']).json);
    } finally {
      reader.close();
    }
    expect(count()).toBe(before + 1);
    expect(() => openComponentTreeReader(dbPath, 'nope')).toThrow('Unknown session: nope');
  });

  it('goes down by default and stops at the requested depth', () => {
    const down = read(['tree', id('Page')]).json;
    expect(down.down.map((edge: { depth: number; child: string }) => [edge.depth, edge.child])).toEqual([
      [1, id('Card')],
      [2, id('Item')],
    ]);
    expect(down).not.toHaveProperty('up');
    expect(read(['tree', id('Page'), '--depth', '1']).json.down).toHaveLength(1);
    expect(read(['tree', id('Item'), '--up']).json.up.map((edge: { parent: string }) => edge.parent)).toEqual([
      id('Card'),
      id('Page'),
    ]);
  });

  it('lists an edge reached along two paths once, at its shortest depth', () => {
    const { json } = withLinks([['Page', 'Card']], () => read(['tree', id('Page')]));
    expect(json.down).toEqual(
      expect.arrayContaining([
        { depth: 1, parent: id('Page'), kind: 'slot', slot: 'children', child: id('Card') },
        { depth: 1, parent: id('Page'), kind: 'slot', slot: 'extra', child: id('Card') },
        { depth: 2, parent: id('Card'), kind: 'slot', slot: 'children', child: id('Item') },
      ]),
    );
    expect(json.down).toHaveLength(3);
  });

  it('returns every edge of a dense multi-slot graph whose paths run into the thousands', () => {
    const levels = [['g0'], ...[1, 2, 3, 4, 5].map((level) => [`g${level}a`, `g${level}b`])];
    const links = levels
      .slice(1)
      .flatMap((level, index) =>
        levels[index]!.flatMap((parent) =>
          level.flatMap((child) =>
            ['one', 'two', 'three'].map((slot) => [parent, slot, child] as [string, string, string]),
          ),
        ),
      );
    const { json } = withGraph(levels.flat(), links, () => read(['tree', 'g0']));
    expect(links).toHaveLength(54);
    expect(json.down).toHaveLength(54);
    expect(Object.keys(json.nodes)).toHaveLength(11);
    expect(json).not.toHaveProperty('truncated');
    expect(json.down.at(-1)).toMatchObject({ depth: 5 });
  });

  it('marks the tree truncated one edge past the cap', () => {
    const children = Array.from({ length: 1001 }, (_, index) => `leaf${index}`);
    const { json } = withGraph(
      ['hub', ...children],
      children.map((child) => ['hub', 's', child]),
      () => read(['tree', 'hub']),
    );
    expect(json.down).toHaveLength(1000);
    expect(json.truncated).toBe(true);
  });

  it('gives an edge reached along paths of different lengths its shortest depth', () => {
    const graph: Array<[string, string, string]> = [
      ['da', 's', 'db'],
      ['db', 's', 'dc'],
      ['da', 's', 'dc'],
      ['dc', 's', 'dd'],
    ];
    const { json } = withGraph(['da', 'db', 'dc', 'dd'], graph, () => read(['tree', 'da']));
    expect(json.down).toEqual([
      { depth: 1, parent: 'da', kind: 'slot', slot: 's', child: 'db' },
      { depth: 1, parent: 'da', kind: 'slot', slot: 's', child: 'dc' },
      { depth: 2, parent: 'db', kind: 'slot', slot: 's', child: 'dc' },
      { depth: 2, parent: 'dc', kind: 'slot', slot: 's', child: 'dd' },
    ]);
    expect(read(['tree', 'dd', '--up']).json.up).toBeUndefined();
  });

  it('marks the edge that closes a cycle and stops there', () => {
    const { json } = withLinks(
      [
        ['Item', 'Page'],
        ['Item', 'Item'],
      ],
      () => read(['tree', id('Page'), '--both']),
    );
    expect(json.down).toHaveLength(4);
    expect(json.down).toEqual(
      expect.arrayContaining([
        { depth: 1, parent: id('Page'), kind: 'slot', slot: 'children', child: id('Card') },
        { depth: 2, parent: id('Card'), kind: 'slot', slot: 'children', child: id('Item') },
        { depth: 3, parent: id('Item'), kind: 'slot', slot: 'extra', child: id('Item'), cycle: true },
        { depth: 3, parent: id('Item'), kind: 'slot', slot: 'extra', child: id('Page'), cycle: true },
      ]),
    );
    expect(json.up).toHaveLength(4);
    expect(json.up).toEqual(
      expect.arrayContaining([
        { depth: 1, parent: id('Item'), kind: 'slot', slot: 'extra', child: id('Page') },
        { depth: 2, parent: id('Card'), kind: 'slot', slot: 'children', child: id('Item') },
        { depth: 2, parent: id('Item'), kind: 'slot', slot: 'extra', child: id('Item'), cycle: true },
        { depth: 3, parent: id('Page'), kind: 'slot', slot: 'children', child: id('Card'), cycle: true },
      ]),
    );
  });
});

describe('findings', () => {
  it('reports no findings for a component that was not generated, and none on its tree node', () => {
    expect(read(['findings', id('Item')]).json).toEqual({ id: id('Item'), status: 'extracted', findings: false });
    expect(read(['tree', id('Card')]).json.nodes[id('Item')]).toMatchObject({ findings: false });
    expect(read(['findings', 'nope']).json.error).toContain('Unknown component id: nope');
  });

  it('returns the applied decisions of a generated component and marks its tree node', () => {
    const db = session.openPipelineDb(dbPath);
    try {
      const item: ToolCall[] = [
        { tool: 'classify_component', description: 'A list item', rationale: { props: 'Label is copy' } },
        {
          tool: 'classify_prop',
          prop: 'label',
          cdf_type: 'string',
          cdf_category: 'content',
          required: true,
          values: ['a', 'b'],
          reason: 'Rendered as text',
        },
      ];
      session.applyToolCalls(db, sessionId, id('Item'), 'Item', item, []);
      const card: ToolCall = { tool: 'classify_slot', slot: 'children', required: false, allowed_components: ['Item'] };
      session.applyToolCalls(db, sessionId, id('Card'), 'Card', [{ ...card, rationale: 'Items' }], []);
    } finally {
      db.close();
    }
    expect(read(['findings', id('Item')]).json).toEqual({
      id: id('Item'),
      status: 'generated',
      findings: true,
      description: 'A list item',
      rationale: { props: 'Label is copy' },
      props: [
        {
          name: 'label',
          cdfType: 'string',
          cdfCategory: 'content',
          required: true,
          rationale: 'Rendered as text',
          values: ['a', 'b'],
        },
      ],
      slots: [],
      links: [],
    });
    const card = read(['findings', id('Card')]).json;
    expect(card.slots).toEqual([{ name: 'children', required: false, rationale: 'Items' }]);
    expect(card.links).toEqual([{ kind: 'slot', slotName: 'children', childId: id('Item'), childName: 'Item' }]);
    expect(read(['tree', id('Card')]).json.nodes[id('Item')]).toMatchObject({ name: 'Item', findings: true });
  });

  it('reports no findings for a component last generated before the current generation run started', () => {
    vi.stubEnv('EDS_GENERATION_STARTED_AT', '9999-01-01T00:00:00.000Z');
    expect(read(['findings', id('Item')]).json).toEqual({ id: id('Item'), status: 'generated', findings: false });
    expect(read(['tree', id('Card')]).json.nodes[id('Item')]).toMatchObject({ findings: false });
    vi.stubEnv('EDS_GENERATION_STARTED_AT', '2000-01-01T00:00:00.000Z');
    expect(read(['findings', id('Item')]).json).toMatchObject({ findings: true });
  });
});

describe('the read log', () => {
  it('writes one row per call with the call id and changes nothing else', () => {
    const before = contents('agent_reads');
    const { stdout } = read(['tree', id('Card'), '--both'], 'call-7');
    read(['component', 'nope']);
    expect(contents('agent_reads')).toEqual(before);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        'SELECT call_id, op, args_json, bytes, ms FROM agent_reads WHERE session_id = ? ORDER BY read_id DESC LIMIT 2',
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    db.close();
    expect(rows[1]).toMatchObject({ call_id: 'call-7', op: 'tree', bytes: Buffer.byteLength(stdout) });
    expect(JSON.parse(String(rows[1]!.args_json))).toEqual({ op: 'tree', componentId: id('Card'), direction: 'both' });
    expect(rows[1]!.ms).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ call_id: null, op: 'component' });
  });

  it('keeps the answer and warns when the log cannot be written', () => {
    const db = new DatabaseSync(dbPath);
    db.exec('ALTER TABLE agent_reads RENAME TO agent_reads_moved');
    try {
      const output = read(['tree', id('Card')]);
      expect(output.exitCode).toBe(0);
      expect(JSON.parse(output.stdout)).toMatchObject({ root: id('Card') });
      expect(output.stderr).toContain('Read log not written');
    } finally {
      db.exec('ALTER TABLE agent_reads_moved RENAME TO agent_reads');
      db.close();
    }
  });

  it('fails without creating a database when the session database is missing', () => {
    const missing = join(root, 'missing', 'pipeline.db');
    vi.stubEnv('EDS_PIPELINE_DB_PATH', missing);
    vi.stubEnv('EDS_SESSION_ID', sessionId);
    const output = readCommand(['tree', id('Card')]);
    expect(output.exitCode).toBe(1);
    expect(output.stderr).toContain(`Session database not found: ${missing}`);
    expect(existsSync(missing)).toBe(false);
  });

  it('prints the answer before writing the log', () => {
    vi.stubEnv('EDS_PIPELINE_DB_PATH', dbPath);
    vi.stubEnv('EDS_SESSION_ID', sessionId);
    const count = () => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      const n = (db.prepare('SELECT count(*) AS n FROM agent_reads').get() as { n: number }).n;
      db.close();
      return n;
    };
    const before = count();
    let atWrite = -1;
    readCommand(['tree', id('Card')], { write: () => (atWrite = count()) });
    expect([atWrite, count()]).toEqual([before, before + 1]);
  });

  it('answers batches of id operations', () => {
    vi.stubEnv('EDS_PIPELINE_DB_PATH', dbPath);
    vi.stubEnv('EDS_SESSION_ID', sessionId);
    const operations = [
      { id: 'a', op: 'component', componentId: id('Item') },
      { id: 'b', op: 'files', componentId: 'nope' },
    ];
    const { stdout, exitCode } = readCommand(['batch'], { readInput: () => JSON.stringify({ operations }) });
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout).results).toEqual([
      expect.objectContaining({ id: 'a', ok: true, result: expect.objectContaining({ name: 'Item' }) }),
      expect.objectContaining({ id: 'b', ok: false }),
    ]);
  });
});

it('prints the same output from the built binary', () => {
  const args = ['tree', id('Card'), '--both'];
  const expected = read(args).stdout;
  const result = spawnSync(process.execPath, [join(packageRoot, 'dist/tools/read.mjs'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, EDS_PIPELINE_DB_PATH: dbPath, EDS_SESSION_ID: sessionId },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(expected);
});
