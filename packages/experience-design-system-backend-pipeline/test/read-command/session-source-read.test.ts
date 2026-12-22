import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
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
    'import { Button } from \'./Button\';\nexport function Card() {\n  return <Button label="Open" tone="loud" />;\n}',
  );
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
  const filePaths = ['Button.tsx', 'Card.tsx', 'Long.tsx'].map(file);
  const extraction = await extractReactComponents(filePaths, undefined, { projectRoot: root });
  mkdirSync(join(root, 'home'));
  dbPath = join(root, 'home', 'pipeline.db');
  const db = session.openPipelineDb(dbPath);
  sessionId = session.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  const stepId = session.createStep(db, sessionId, 'analyze extract', {});
  const { components } = extraction;
  session.storeRawComponents(db, sessionId, components, { extractionDiagnostics: extraction.extractionDiagnostics });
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
      scannedFiles: filePaths.map((path) => relative(root, path)),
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
      nextStart: null,
    });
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
  });

  it('pages the imports of the definition file and the files that import it', () => {
    const imports = read(['imports', id('Card')]).json;
    expect(imports).toMatchObject({ id: id('Card'), file: { path: file('Card.tsx') }, total: 1 });
    expect(imports.entries).toEqual([
      {
        pointer: expect.stringMatching(/^@[a-f0-9]{64}$/),
        outcome: 'resolved',
        file: expect.objectContaining({ path: file('Button.tsx') }),
      },
    ]);
    expect(read(['exact', imports.entries[0].pointer]).json).toMatchObject({ specifier: './Button' });
    const importers = read(['importers', id('Button')]).json;
    expect(importers.entries.map((entry: { file: { path: string } }) => entry.file.path)).toContain(file('Card.tsx'));
    expect(read(['importers', id('Card')]).json).toMatchObject({ total: 0, entries: [], nextOffset: null });
    expect(read(['imports', 'nope']).json.error).toContain('Unknown component id: nope');
  });
});
