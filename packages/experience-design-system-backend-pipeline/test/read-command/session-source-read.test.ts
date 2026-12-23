import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { captureComposeAndPublishExtractionSource } from '../../src/steps/extraction/source-evidence/capture-compose-and-publish.js';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { extractReactComponents } from '../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { readCommand } from '../../src/source-evidence/indexed-evidence/read-command.js';

let root: string;
let dbPath: string;
let sessionId: string;
const file = (name: string) => join(root, 'src', name);
const id = (name: string) => deriveComponentId(name, file(`${name}.tsx`));
const LONG_LINES = 1200;
const WIDE_TEXT = `export const wide = '${'y'.repeat(70000)}';\nexport function Wide() {\n  return <p>{wide}</p>;\n}\n`;

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'session-source-read-')));
  mkdirSync(join(root, 'src'));
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { jsx: 'preserve', module: 'ESNext', moduleResolution: 'Bundler', noLib: true },
      include: ['src'],
    }),
  );
  writeFileSync(
    file('Button.tsx'),
    [
      'export interface ButtonProps {',
      '  label: string;',
      "  tone?: 'loud' | 'quiet';",
      '}',
      'export function Button(props: ButtonProps) {',
      '  return <button data-tone={props.tone}>{props.label}</button>;',
      '}',
    ].join('\n'),
  );
  writeFileSync(
    file('Card.tsx'),
    [
      "import { Button } from './Button';",
      "import { Long } from './Long';",
      'export function Card() {',
      '  return <div><Button label="Open" tone="loud" /><Long /></div>;',
      '}',
    ].join('\n'),
  );
  writeFileSync(file('Wide.tsx'), WIDE_TEXT);
  writeFileSync(
    file('Long.tsx'),
    [
      ...Array.from({ length: LONG_LINES }, (_, line) => `const text${line} = '${'x'.repeat(40)}';`),
      'export function Long() {',
      '  return <p>{text0}</p>;',
      '}',
    ].join('\n'),
  );
  writeFileSync(
    file('Button.stories.tsx'),
    [
      "import { Button } from './Button';",
      "export default { title: 'Atoms/Button', component: Button, args: { label: 'Go' } };",
      "export const Primary = { args: { tone: 'loud' } };",
      'export const Inline = { render: () => <Button label="Inline" /> };',
    ].join('\n'),
  );
  const filePaths = ['Button.tsx', 'Card.tsx', 'Long.tsx', 'Wide.tsx'].map(file);
  const extraction = await extractReactComponents(filePaths, undefined, { projectRoot: root });
  mkdirSync(join(root, 'home'));
  dbPath = join(root, 'home', 'pipeline.db');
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
  db.close();
}, 60000);
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

function read(args: string[]) {
  vi.stubEnv('EDS_PIPELINE_DB_PATH', dbPath);
  vi.stubEnv('EDS_SESSION_ID', sessionId);
  const output = readCommand(args);
  return { ...output, json: output.stdout ? JSON.parse(output.stdout) : JSON.parse(output.stderr.split('\n')[0]!) };
}

describe('source by component id', () => {
  it('reads the whole definition file by default', () => {
    const { json, exitCode } = read(['source', id('Button')]);
    expect(exitCode).toBe(0);
    expect(json).toMatchObject({
      id: id('Button'),
      file: { path: file('Button.tsx'), pointer: expect.stringMatching(/^@[a-f0-9]{64}$/), coverage: 'full' },
      lines: 7,
      nextStart: null,
    });
    expect(json).not.toHaveProperty('nextColumn');
    expect(json.ranges).toEqual([
      { startLine: 1, endLine: 7, text: expect.stringContaining('export function Button(props: ButtonProps)') },
    ]);
  });

  it('reads an inclusive line range', () => {
    expect(read(['source', id('Button'), '5', '6']).json.ranges).toEqual([
      {
        startLine: 5,
        endLine: 6,
        text: 'export function Button(props: ButtonProps) {\n  return <button data-tone={props.tone}>{props.label}</button>;',
      },
    ]);
  });

  it('pages a long file with nextStart', () => {
    const first = read(['source', id('Long')]).json;
    expect(first.nextStart).toBeGreaterThan(1);
    expect(first.ranges.at(-1).endLine).toBe(first.nextStart - 1);
    const lines = [first];
    while (lines.at(-1).nextStart !== null)
      lines.push(read(['source', id('Long'), String(lines.at(-1).nextStart)]).json);
    expect(lines.at(-1).ranges.at(-1)).toMatchObject({ endLine: LONG_LINES + 3, text: expect.stringContaining('}') });
    expect(
      lines.flatMap((page) => page.ranges).reduce((sum, range) => sum + range.endLine - range.startLine + 1, 0),
    ).toBe(LONG_LINES + 3);
  });

  it('continues inside a line longer than one page and counts the trailing newline as a line', () => {
    const pages = [read(['source', id('Wide')]).json];
    expect(pages[0]).toMatchObject({ lines: 5, nextStart: 1, nextColumn: 32768 });
    while (pages.at(-1).nextStart !== null) {
      const { nextStart, nextColumn } = pages.at(-1);
      pages.push(
        read(['source', id('Wide'), String(nextStart), ...(nextColumn ? ['--column', String(nextColumn)] : [])]).json,
      );
    }
    expect(pages).toHaveLength(3);
    let text = '';
    let line = 1;
    for (const range of pages.flatMap((page) => page.ranges)) {
      text += (range.startLine > line ? '\n' : '') + range.text;
      line = range.endLine;
    }
    expect(text).toBe(WIDE_TEXT);
    expect(read(['source', id('Wide'), '2', '3']).json).toMatchObject({ lines: 5, nextStart: null });
  });

  it('returns an empty page with the line count for a range past the end of the file', () => {
    expect(read(['source', id('Button'), '9999']).json).toMatchObject({ lines: 7, ranges: [], nextStart: null });
    expect(read(['source', id('Button'), '7', '20']).json.ranges).toEqual([{ startLine: 7, endLine: 7, text: '}' }]);
  });

  it('rejects an empty range and an unknown id', () => {
    expect(read(['source', id('Button'), '6', '5']).json.error).toBe(
      'Expected an inclusive positive source line range',
    );
    expect(read(['source', 'nope']).json.error).toContain('Unknown component id: nope');
  });
});

describe('candidates by component id', () => {
  it('returns the stored representation candidates of one input', () => {
    const { json, exitCode } = read(['candidates', id('Button'), 'tone']);
    expect(exitCode).toBe(0);
    expect(json).toMatchObject({ candidateSetHash: expect.any(String), candidates: expect.any(Array) });
    expect(read(['candidates', id('Button'), 'missing']).json.error).toBe('Expected one exact source input');
    expect(read(['candidates', 'nope', 'tone']).json.error).toContain('Unknown component id: nope');
  });
});

describe('story evidence by component id', () => {
  it('pages story rows and requires includeStories', () => {
    expect(read(['component_stories', id('Button')]).json.error).toBe('Story evidence requires includeStories true');
    const page = read(['component_stories', id('Button'), 'true', '0', '1']).json;
    expect(page).toMatchObject({
      total: 3,
      nextOffset: 1,
      entries: [{ evidenceKind: 'story', title: 'Atoms/Button' }],
    });
  });

  it('returns the story values of one input', () => {
    const page = read(['prop_evidence', id('Button'), 'tone', 'true']).json;
    expect(page.entries).toEqual([expect.objectContaining({ entry: 'story', story: 'Primary', value: 'loud' })]);
    expect(read(['prop_evidence', 'nope', 'tone', 'true']).json.error).toContain('Unknown component id: nope');
  });

  it('resolves a story ordinal to a source snippet', () => {
    const story = read(['component_stories', id('Button'), 'true']).json.entries.at(-1);
    const { json } = read(['read_location', String(story.evidenceOrdinal)]);
    expect(json).toMatchObject({ evidenceKind: 'story', startLine: 4, snippet: { startLine: 4, truncated: false } });
    expect(json.snippet.text).toContain('<Button label="Inline" />');
    expect(read(['read_location', '1000000']).json.error).toBe('Unknown evidence ordinal');
  });
});

describe('symbols, imports and importers', () => {
  it('finds the components declared or referenced under one name', () => {
    const { json } = read(['find_symbol', 'Button']);
    expect(json.entries).toContainEqual({
      componentId: id('Button'),
      role: 'definition',
      file: expect.objectContaining({ path: file('Button.tsx'), pointer: expect.stringMatching(/^@[a-f0-9]{64}$/) }),
    });
    expect(read(['find_symbol', 'Nothing']).json).toMatchObject({ total: 0, entries: [] });
    const first = read(['find_symbol', 'Button', '0', '1']).json;
    expect(first.total).toBeGreaterThan(1);
    expect(first).toMatchObject({ offset: 0, nextOffset: 1 });
    expect(first.entries).toHaveLength(1);
    const second = read(['find_symbol', 'Button', '1', '1']).json;
    expect(second).toMatchObject({ offset: 1, entries: [expect.anything()] });
    expect(second.entries[0]).not.toEqual(first.entries[0]);
  });

  it('pages the imports of the definition file and the files that import it', () => {
    const imports = read(['imports', id('Card'), '0', '1']).json;
    expect(imports).toMatchObject({ id: id('Card'), file: { path: file('Card.tsx') }, total: 2, nextOffset: 1 });
    expect(imports.entries).toEqual([
      {
        pointer: expect.stringMatching(/^@[a-f0-9]{64}$/),
        outcome: 'resolved',
        file: expect.objectContaining({ path: file('Button.tsx') }),
      },
    ]);
    expect(read(['imports', id('Card'), '1', '1']).json).toMatchObject({
      offset: 1,
      nextOffset: null,
      entries: [{ outcome: 'resolved', file: { path: file('Long.tsx') } }],
    });
    expect(read(['exact', imports.entries[0].pointer]).json).toMatchObject({ specifier: './Button' });
    const importers = read(['importers', id('Button')]).json;
    expect(importers.entries.map((entry: { file: { path: string } }) => entry.file.path)).toContain(file('Card.tsx'));
    expect(read(['importers', id('Card')]).json).toMatchObject({ total: 0, entries: [], nextOffset: null });
    expect(read(['imports', 'nope']).json.error).toContain('Unknown component id: nope');
  });
});

describe('omission proofs by component id', () => {
  function withProofs<T>(proofs: Record<string, string>, run: () => T): T {
    const db = new DatabaseSync(dbPath);
    const update = db.prepare(
      'UPDATE raw_props SET omission_proof_json = ? WHERE session_id = ? AND component_id = ? AND name = ?',
    );
    try {
      for (const [name, proof] of Object.entries(proofs)) update.run(proof, sessionId, id('Button'), name);
      return run();
    } finally {
      db.prepare('UPDATE raw_props SET omission_proof_json = NULL WHERE session_id = ?').run(sessionId);
      db.close();
    }
  }

  it('pages the stored proofs of the excluded props, with the file of each call', () => {
    const button = read(['source', id('Button')]).json.file;
    const proof = JSON.stringify({
      kind: 'runtime-callback',
      calls: [
        { fileId: button.fileId, start: 120, end: 140 },
        { fileId: 'missing', start: 1, end: 2 },
      ],
    });
    withProofs({ label: proof, tone: '{"kind":"unknown"}' }, () => {
      const first = read(['omissions', id('Button'), '0', '1']).json;
      expect(first).toEqual({
        id: id('Button'),
        total: 2,
        offset: 0,
        nextOffset: 1,
        entries: [
          {
            name: 'label',
            kind: 'runtime-callback',
            calls: [
              { start: 120, end: 140, startLine: 5, endLine: 6, file: button },
              { start: 1, end: 2, file: { fileId: 'missing', status: 'not-captured' } },
            ],
          },
        ],
      });
      expect(read(['source', id('Button'), '5', '6']).json.ranges[0].text).toContain('export function Button');
      expect(read(['omissions', id('Button'), '1', '1']).json).toMatchObject({
        nextOffset: null,
        entries: [{ name: 'tone', status: 'invalid' }],
      });
    });
  });

  it('returns an empty page for a component with no proofs and the closest ids for an unknown id', () => {
    expect(read(['omissions', id('Button')]).json).toMatchObject({ total: 0, entries: [], nextOffset: null });
    expect(read(['omissions', id('Card')]).json).toMatchObject({ total: 0, entries: [] });
    expect(read(['omissions', 'nope']).json.error).toContain('Unknown component id: nope');
    expect(read(['omissions', id('Button'), '0', '0']).json.error).toBe('Page size must be positive');
  });
});

describe('usages by component id', () => {
  it('leaves story files out by default and includes them with --include-stories true', () => {
    const renders = read(['component_usages', id('Button')]).json;
    expect(renders).toMatchObject({ id: id('Button'), total: 1, nextOffset: null });
    expect(renders.entries.map(({ path }: { path: string }) => path)).toEqual([file('Card.tsx')]);
    const withStories = read(['component_usages', id('Button'), '--include-stories', 'true']).json;
    expect(withStories.total).toBe(2);
    expect(withStories.entries.map(({ kind, path }: Record<string, unknown>) => [kind, path])).toEqual([
      ['jsx', file('Button.stories.tsx')],
      ['jsx', file('Card.tsx')],
    ]);
    const all = read(['component_usages', id('Button'), '--all', '0', '50']).json;
    expect(all.entries.map(({ kind, path, startLine }: Record<string, unknown>) => [kind, path, startLine])).toEqual([
      ['value', file('Button.tsx'), 5],
      ['import', file('Card.tsx'), 1],
      ['jsx', file('Card.tsx'), 4],
      ['value', file('Card.tsx'), 4],
    ]);
    expect(all.total).toBe(4);
    expect(read(['component_usages', id('Button'), '--include-stories', 'yes']).json.error).toBe('Expected boolean');
  });

  it('pages the render sites of one component, each resolvable with read_location', () => {
    const stories = ['--include-stories', 'true'];
    const renders = read(['component_usages', id('Button'), ...stories]).json;
    expect(renders).toMatchObject({ id: id('Button'), offset: 0, nextOffset: null });
    expect(renders.total).toBe(2);
    const card = renders.entries.find(
      (entry: { path: string; startLine: number }) => entry.path === file('Card.tsx') && entry.startLine === 4,
    );
    expect(card).toEqual({
      evidenceOrdinal: expect.any(Number),
      kind: 'jsx',
      path: file('Card.tsx'),
      startOffset: expect.any(Number),
      endOffset: expect.any(Number),
      startLine: 4,
      endLine: 4,
    });
    const location = read(['read_location', String(card.evidenceOrdinal)]).json;
    expect(location).toMatchObject({ evidenceKind: 'usage', startLine: 4 });
    expect(location.snippet.text).toContain('<Button label="Open"');
    const first = read(['component_usages', id('Button'), ...stories, '0', '1']).json;
    expect(first).toMatchObject({ total: renders.total, nextOffset: 1, entries: [renders.entries[0]] });
    expect(read(['component_usages', id('Button'), ...stories, '1', '1']).json.entries).toEqual([renders.entries[1]]);
  });

  it('adds every other reference with --all', () => {
    const stories = ['--include-stories', 'true'];
    const renders = read(['component_usages', id('Button'), ...stories, '0', '50']).json.entries;
    const all = read(['component_usages', id('Button'), '--all', ...stories, '0', '50']).json;
    expect(all.total).toBe(9);
    expect(all.entries.map(({ kind, path, startLine }: Record<string, unknown>) => [kind, path, startLine])).toEqual([
      ['import', file('Button.stories.tsx'), 1],
      ['value', file('Button.stories.tsx'), 2],
      ['value', file('Button.stories.tsx'), 2],
      ['jsx', file('Button.stories.tsx'), 4],
      ['value', file('Button.stories.tsx'), 4],
      ['value', file('Button.tsx'), 5],
      ['import', file('Card.tsx'), 1],
      ['jsx', file('Card.tsx'), 4],
      ['value', file('Card.tsx'), 4],
    ]);
    expect(all.entries).toEqual(expect.arrayContaining(renders));
    expect(read(['component_usages', id('Card')]).json).toMatchObject({ total: 0, entries: [], nextOffset: null });
    expect(read(['component_usages', id('Card'), '--all']).json).toMatchObject({
      total: 1,
      entries: [{ kind: 'value', path: file('Card.tsx'), startLine: 3, endLine: 3 }],
    });
  });

  it('rejects an unknown reference choice, an unknown id and an empty page', () => {
    expect(read(['component_usages', id('Button'), '--references', 'imports']).json.error).toBe(
      'Expected renders, all',
    );
    expect(read(['component_usages', id('Button'), '--references', '']).json.error).toBe('Expected renders, all');
    expect(read(['component_usages', 'nope']).json.error).toContain('Unknown component id: nope');
    expect(read(['component_usages', id('Button'), '0', '0']).json.error).toBe('Page size must be positive');
  });
});
