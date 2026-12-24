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
import { signalId } from '../../src/persistence/src/session/repositories/shared/signal-id.js';
import { readCommand } from '../../src/source-evidence/indexed-evidence/read-command.js';
import {
  openComponentTreeReader,
  SessionEvidenceReader,
} from '../../src/source-evidence/indexed-evidence/session-reader.js';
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
  const first = (output.stdout || output.stderr).split('\n')[0]!;
  return { ...output, json: JSON.parse(first) };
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

function withSql<T>(statements: Array<[string, ...Array<string | null>]>, undo: string[], run: () => T): T {
  const db = new DatabaseSync(dbPath);
  try {
    for (const [sql, ...values] of statements) db.prepare(sql).run(...values);
    return run();
  } finally {
    for (const sql of undo) db.prepare(sql).run(sessionId);
    db.close();
  }
}

function frames(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .trim()
    .split('\n')
    .map((frame) => JSON.parse(frame) as Record<string, unknown>);
}

function readRows(): Array<Record<string, unknown>> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare('SELECT call_id, op, args_json, bytes FROM agent_reads WHERE session_id = ? ORDER BY read_id')
      .all(sessionId) as Array<Record<string, unknown>>;
  } finally {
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
    expect(Object.keys(json).sort()).toEqual(
      ['definition', 'framework', 'id', 'links', 'name', 'needsReview', 'props', 'slots'].sort(),
    );
    expect(json).toMatchObject({ id: id('Card'), name: 'Card', framework: 'react' });
    expect(json.props).toEqual([
      {
        name: 'tone',
        type: '"loud" | "quiet"',
        required: 1,
        sourceStartLine: 4,
        sourceEndLine: 4,
        allowedValues: ['loud', 'quiet'],
      },
    ]);
    expect(json.slots).toEqual([{ name: 'children', isDefault: 1 }]);
    expect(json.links).toEqual([{ kind: 'slot', slotName: 'children', childId: id('Item'), childName: 'Item' }]);
    expect(json.definition).toEqual({ path: file('Card.tsx'), pointer: expect.stringMatching(/^@[a-f0-9]{64}$/) });
    expect(read(['read', json.definition.pointer]).json).toMatchObject({ captured: expect.anything() });
  });

  it('keeps the selection fields and leaves out earlier answers', () => {
    const json = withSql(
      [
        [
          "UPDATE raw_components SET reject_reason = 'a page', extraction_confidence = 3, status = 'generated' WHERE session_id = ? AND component_id = ?",
          sessionId,
          id('Card'),
        ],
        [
          'UPDATE raw_props SET cdf_type = \'string\', cdf_category = \'design\', rationale = \'x\', source_defaults_json = \'{"state":"unknown","reason":"r"}\', omission_proof_json = ? WHERE session_id = ? AND component_id = ?',
          JSON.stringify({ kind: 'runtime-callback', calls: [{ fileId: 'f', start: 1, end: 2 }] }),
          sessionId,
          id('Card'),
        ],
        [
          "INSERT INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by) VALUES (?, ?, 'slot', 'extra', ?, 'generate')",
          sessionId,
          id('Card'),
          id('Page'),
        ],
      ],
      [
        "UPDATE raw_components SET reject_reason = NULL, extraction_confidence = NULL, status = 'extracted' WHERE session_id = ?",
        'UPDATE raw_props SET cdf_type = NULL, cdf_category = NULL, rationale = NULL, source_defaults_json = NULL, omission_proof_json = NULL WHERE session_id = ?',
        "DELETE FROM component_links WHERE session_id = ? AND decided_by = 'generate'",
      ],
      () => read(['component', id('Card')]).json,
    );
    expect(json).toMatchObject({ rejectReason: 'a page', extractionConfidence: 3, needsReview: 0 });
    expect(json).not.toHaveProperty('status');
    expect(json.props[0]).toMatchObject({
      name: 'tone',
      omissionProof: 'runtime-callback',
      sourceDefaults: { state: 'unknown', reason: 'r' },
    });
    expect(Object.keys(json.props[0])).not.toEqual(expect.arrayContaining(['cdfType']));
    expect(Object.keys(json.props[0])).not.toEqual(expect.arrayContaining(['cdfCategory']));
    expect(json.links.map((link: { childId: string }) => link.childId)).toEqual([id('Item')]);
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
      'Expected component, validate, signals, tree, findings, files, file, remote_names, remote_similar, remote, remote_diff, tokens, read, exact, list, source, candidates, model, component_stories, prop_evidence, read_location, find_symbol, imports, importers, component_usages or omissions',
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

  it('returns every fact of a signal without its id, and its pointer reads the evidence', () => {
    const { json } = read(['signals', id('Card')]);
    for (const entry of json.entries) expect(entry).not.toHaveProperty('signalId');
    const rejected = json.entries.find((entry: { category: string }) => entry.category === 'rejected-call');
    expect(Object.keys(rejected).sort()).toEqual(
      ['category', 'certainty', 'pointer', 'reason', 'subjectId', 'subjectName']
        .filter((key) => key in rejected)
        .sort(),
    );
    expect(rejected).toMatchObject({
      category: 'rejected-call',
      reason: expect.any(String),
      certainty: expect.any(String),
    });
    expect(read(['read', rejected.pointer]).json).toMatchObject({ kind: 'jsx', expression: '<Tag />' });
    const unresolved = json.entries.find((entry: { category: string }) => entry.category === 'import-unresolved');
    expect(unresolved).toEqual({ path: file('Card.tsx'), category: 'import-unresolved', pointer: expect.any(String) });
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const stored = [
      ...(
        db
          .prepare('SELECT signal_id FROM component_signals WHERE session_id = ? AND component_id = ?')
          .all(sessionId, id('Card')) as Array<{ signal_id: string }>
      ).map((row) => row.signal_id),
      ...(
        db
          .prepare('SELECT signal_id FROM file_signals WHERE session_id = ? AND path = ?')
          .all(sessionId, file('Card.tsx')) as Array<{ signal_id: string }>
      ).map((row) => row.signal_id),
    ];
    db.close();
    const raw = (pointer: string) => pointer.replace(/^@/, '');
    const derived = json.entries.map(
      (entry: {
        category: string;
        path?: string;
        pointer: string;
        reason: string;
        subjectId?: string;
        subjectName?: string;
      }) =>
        entry.path
          ? signalId(entry.category, entry.path, raw(entry.pointer))
          : signalId(
              entry.category,
              entry.subjectId ?? entry.subjectName ?? null,
              `${raw(entry.pointer)}:${entry.reason}`,
            ),
    );
    expect(derived.sort()).toEqual(stored.sort());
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
    expect(first).toEqual({ total: all.total, nextOffset: 1, entries: [all.entries[0]] });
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
    for (const entry of json.entries) expect(Object.keys(entry).sort()).toEqual(['path', 'pointer', 'roles']);
    const paged = read(['files', id('Card'), '0', '1']).json;
    expect(paged).toEqual({ total: json.total, nextOffset: 1, entries: [json.entries[0]] });
  });

  it('lists the components in a file with the file and its signals', () => {
    const { json } = read(['file', file('Card.tsx')]);
    expect(json.file).toEqual({ path: file('Card.tsx'), pointer: expect.stringMatching(/^@/) });
    expect(json.owners).not.toHaveProperty('offset');
    for (const signal of json.signals) expect(Object.keys(signal).sort()).toEqual(['category', 'pointer']);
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
    expect(json).not.toHaveProperty('root');
    const reader = SessionEvidenceReader.open(dbPath, sessionId);
    expect(reader.tree(id('Card'), 'both', undefined).root).toBe(id('Card'));
    reader.close();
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
      expect(reader.tree(id('Card'))).toEqual({ root: id('Card'), ...read(['tree', id('Card'), '--both']).json });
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

  it('reports a component accepted for the current run as pending until it is generated in it', () => {
    vi.stubEnv('EDS_GENERATION_STARTED_AT', '9999-01-01T00:00:00.000Z');
    expect(read(['findings', id('Item')]).json).toEqual({ id: id('Item'), findings: false, pending: true });
    expect(read(['tree', id('Card')]).json.nodes[id('Item')]).toMatchObject({ findings: false });
    vi.stubEnv('EDS_GENERATION_STARTED_AT', '2000-01-01T00:00:00.000Z');
    expect(read(['findings', id('Item')]).json).toMatchObject({ findings: true });
  });

  it('offers the wait line on a pending component only when the runner can resume the call', () => {
    vi.stubEnv('EDS_GENERATION_STARTED_AT', '9999-01-01T00:00:00.000Z');
    vi.stubEnv('EDS_GENERATION_WAIT', '1');
    expect(read(['findings', id('Item')]).json).toEqual({
      id: id('Item'),
      findings: false,
      pending: true,
      next: `End your turn with {"wait":"${id('Item')}"} if you need its decisions.`,
    });
  });

  it('answers a held component and one outside the run as settled, not pending', () => {
    vi.stubEnv('EDS_GENERATION_STARTED_AT', '9999-01-01T00:00:00.000Z');
    vi.stubEnv('EDS_GENERATION_WAIT', '1');
    const db = session.openPipelineDb(dbPath);
    try {
      db.prepare(
        "UPDATE raw_components SET status = 'held', cdf_schema = '{}' WHERE session_id = ? AND component_id = ?",
      ).run(sessionId, id('Item'));
      db.prepare("UPDATE raw_components SET status = 'extracted' WHERE session_id = ? AND component_id = ?").run(
        sessionId,
        id('Card'),
      );
      expect(read(['findings', id('Item')]).json).toEqual({ id: id('Item'), status: 'held', findings: false });
      expect(read(['findings', id('Card')]).json).toEqual({ id: id('Card'), status: 'extracted', findings: false });
    } finally {
      db.prepare(
        "UPDATE raw_components SET status = 'generated', cdf_schema = NULL WHERE session_id = ? AND component_id IN (?, ?)",
      ).run(sessionId, id('Item'), id('Card'));
      db.close();
    }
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
      expect(JSON.parse(output.stdout)).toMatchObject({ nodes: { [id('Card')]: { name: 'Card' } } });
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

  it('has no batch operation', () => {
    expect(read(['batch']).json.error).toContain('Expected component, validate, signals');
  });
});

describe('several operations in one command', () => {
  const ok = (op: string, args: string[]) => ({ op, args, result: expect.anything() });

  it('prints one framed line per operation, in order, and logs one row per operation', () => {
    const before = readRows().length;
    const { stdout, exitCode, stderr } = read(
      [
        'component',
        id('Item'),
        '+',
        'files',
        'nope',
        '+',
        'tree',
        id('Card'),
        '--up',
        '+',
        'tree',
        id('Card'),
        'extra',
      ],
      'components:x:1',
    );
    expect([exitCode, stderr]).toEqual([0, '']);
    const lines = frames(stdout);
    expect(lines).toEqual([
      ok('component', [id('Item')]),
      { op: 'files', args: ['nope'], error: expect.stringContaining('Unknown component id: nope') },
      ok('tree', [id('Card'), '--up']),
      { op: 'tree', args: [id('Card'), 'extra'], error: 'Unexpected trailing arguments; join operations with +' },
    ]);
    expect(lines[0]!.result).toEqual(read(['component', id('Item')]).json);
    const rows = readRows().slice(before, before + 4);
    expect(rows.map((row) => [row.call_id, row.op])).toEqual([
      ['components:x:1', 'component'],
      ['components:x:1', 'files'],
      ['components:x:1', 'tree'],
      ['components:x:1', 'tree'],
    ]);
    expect(rows.map((row) => row.bytes)).toEqual(stdout.split(/(?<=\n)/).map((frame) => Buffer.byteLength(frame)));
    expect(JSON.parse(String(rows[2]!.args_json))).toEqual({ op: 'tree', componentId: id('Card'), direction: 'up' });
  });

  it('runs up to eight operations and exits 1 only when every operation fails', () => {
    const eight = Array.from({ length: 8 }, () => ['tree', id('Card')]).flatMap((op, index) =>
      index ? ['+', ...op] : op,
    );
    expect(frames(read(eight).stdout)).toHaveLength(8);
    const failed = read(['component', 'nope', '+', 'signals', 'nope']);
    expect(failed.exitCode).toBe(1);
    expect(frames(failed.stdout).map((frame) => frame.op)).toEqual(['component', 'signals']);
  });

  it('runs nothing for nine operations or an empty operation', () => {
    const before = readRows().length;
    const nine = Array.from({ length: 9 }, () => ['tree', id('Card')]).flatMap((op, index) =>
      index ? ['+', ...op] : op,
    );
    for (const [args, error] of [
      [nine, 'Expected at most 8 operations per command'],
      [['tree', id('Card'), '+', '+', 'tree', id('Card')], 'Empty operation; write one operation between each +'],
      [['+', 'tree', id('Card')], 'Empty operation; write one operation between each +'],
      [['tree', id('Card'), '+'], 'Empty operation; write one operation between each +'],
    ] as const) {
      const output = read([...args]);
      expect([output.exitCode, output.stdout, output.json]).toEqual([1, '', { error }]);
    }
    expect(readRows()).toHaveLength(before);
  });

  it('keeps a word that contains + or quoted JSON as one argument', () => {
    const json = '{"reason":"it\\u0027s; a | b && c + d"}';
    const lines = frames(read(['find_symbol', 'a+b', '+', 'find_symbol', json]).stdout);
    expect(lines.map((frame) => frame.args)).toEqual([['a+b'], [json]]);
    const long = 'x'.repeat(5000);
    expect(frames(read(['tree', id('Card'), '+', 'find_symbol', long]).stdout)[1]).toMatchObject({ args: [long] });
    expect(lines.every((frame) => 'result' in frame)).toBe(true);
  });
});

describe('work', () => {
  it('returns the assignment, the component and source page 1 for a generate call', () => {
    const before = contents('agent_reads');
    const { stdout, exitCode } = read(['work'], `components:${id('Card')}:2`);
    expect(exitCode).toBe(0);
    expect(contents('agent_reads')).toEqual(before);
    const lines = frames(stdout);
    expect(lines).toEqual([
      { op: 'work', args: [], result: { assignment: { id: id('Card'), key: 'Card', file: file('Card.tsx') } } },
      { op: 'component', args: [id('Card')], result: read(['component', id('Card')]).json },
      { op: 'source', args: [id('Card')], result: read(['source', id('Card')]).json },
    ]);
  });

  it('adds the omissions only when a prop has a proof, and runs with other operations', () => {
    const proof = JSON.stringify({ kind: 'runtime-callback', calls: [{ fileId: 'f', start: 1, end: 2 }] });
    const lines = withSql(
      [
        [
          "UPDATE raw_props SET omission_proof_json = ? WHERE session_id = ? AND component_id = ? AND name = 'tone'",
          proof,
          sessionId,
          id('Card'),
        ],
      ],
      ['UPDATE raw_props SET omission_proof_json = NULL WHERE session_id = ?'],
      () => frames(read(['work', '+', 'imports', id('Card')], `components:${id('Card')}:1`).stdout),
    );
    expect(lines.map((frame) => frame.op)).toEqual(['work', 'component', 'source', 'omissions', 'imports']);
    expect(lines[3]!.result).toMatchObject({ total: 1, entries: [{ name: 'tone', kind: 'runtime-callback' }] });
  });

  it('allows one work per command and counts its reads toward the limit', () => {
    const call = `components:${id('Card')}:1`;
    const ops = (count: number) => Array.from({ length: count }, () => ['+', 'tree', id('Card')]).flat();
    expect(frames(read(['work', ...ops(6)], call).stdout)).toHaveLength(9);
    const before = readRows().length;
    for (const [args, error] of [
      [['work', ...ops(7)], 'Expected at most 8 operations per command'],
      [['work', '+', 'work'], 'Expected at most one work per command'],
    ] as const) {
      const output = read([...args], call);
      expect([output.exitCode, output.stdout, output.json]).toEqual([1, '', { error }]);
    }
    expect(readRows()).toHaveLength(before);
  });

  it('lists work in help only for an agent with a bundle, and the join line for every agent', () => {
    const usage = (callId?: string) => read(['help'], callId).json.usage as string[];
    const lines = (callId?: string) => usage(callId).filter((entry) => / (work|OP ARGS \+ OP ARGS): /.test(entry));
    expect(lines(`components:${id('Card')}:1`)).toEqual([
      expect.stringContaining(' work: your assignment'),
      expect.stringContaining('in one command (work counts its reads), with +'),
    ]);
    expect(lines('model-component:abc:1')).toEqual([
      expect.stringContaining(' work: your assignment and the model read of each input to name (up to 7).'),
      expect.stringContaining('in one command (work counts its reads), with +'),
    ]);
    for (const callId of [`select:${id('Card')}:1`, undefined])
      expect(lines(callId)).toEqual([expect.stringContaining('in one command, with +')]);
  });

  it('needs a runner call id and an agent with a bundle, and takes no arguments', () => {
    expect(frames(read(['work']).stdout)).toEqual([{ op: 'work', args: [], error: 'work needs a runner call' }]);
    expect(read(['work']).exitCode).toBe(1);
    expect(frames(read(['work'], 'select:abc:1').stdout)[0]!.error).toBe(
      'No work bundle for agent select; bundles exist for components, model-component',
    );
    expect(frames(read(['work', id('Item')], `components:${id('Card')}:1`).stdout)).toEqual([
      { op: 'work', args: [id('Item')], error: 'Unexpected trailing arguments; work takes no arguments' },
    ]);
    expect(frames(read(['work'], 'components:nope:1').stdout)[0]!.error).toContain('Unknown component id: nope');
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

it('keeps + and a single-quoted JSON word apart through a shell', () => {
  const command = [
    `'${process.execPath}'`,
    `'${join(packageRoot, 'dist/tools/read.mjs')}'`,
    'component',
    id('Item'),
    '+',
    'find_symbol',
    `'{"reason":"it\\u0027s; a | b && c"}'`,
  ].join(' ');
  const result = spawnSync('/bin/sh', ['-c', command], {
    encoding: 'utf8',
    env: { ...process.env, EDS_PIPELINE_DB_PATH: dbPath, EDS_SESSION_ID: sessionId },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(frames(result.stdout).map(({ op, args }) => [op, args])).toEqual([
    ['component', [id('Item')]],
    ['find_symbol', ['{"reason":"it\\u0027s; a | b && c"}']],
  ]);
});
