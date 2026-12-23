import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { captureComposeAndPublishExtractionSource } from '../src/steps/extraction/source-evidence/capture-compose-and-publish.js';
import * as session from '../src/persistence/src/session/repositories/db.js';
import { deriveComponentId } from '../src/persistence/src/session/helpers/components/derive-component-id.js';
import { extractReactComponents } from '../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { writeIndexedEvidence } from '../src/source-evidence/indexed-evidence/write.js';
import { readEvidenceBatch } from '../src/source-evidence/indexed-evidence/read.js';
import type { RawComponentDefinition } from '../src/steps/extraction/src/types/component.js';
import { expandRepresentationCandidates } from '../src/persistence/src/session/repositories/representation-candidates.js';
import {
  capturedSourceTypeGraphFiles,
  loadPropSourceGraph,
} from '../src/persistence/src/session/repositories/source-type-graphs.js';
import { openCapturedSource } from '../src/persistence/src/session/repositories/source-evidence-store/index.js';
import type { SourceCapture } from '../src/steps/extraction/source-evidence/types.js';

let root: string;
let evidence: string;
let buttonIndex: number;
let extracted: RawComponentDefinition[];
let fixtureSessionId: string;
const button = () => `/components/${buttonIndex}`;
let db: ReturnType<typeof session.openPipelineDb>;
const write = (path: string, text: string) => {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), text);
  return join(root, path);
};
const read = (operation: Record<string, unknown>) => {
  const [result] = readEvidenceBatch(evidence, { operations: [{ id: 'x', ...operation }] }).results;
  if (!result!.ok) throw new Error(result!.error.message);
  return result!.result as Record<string, any>;
};

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'evidence-queries-')));
  const options = { jsx: 'preserve', module: 'ESNext', moduleResolution: 'Bundler', noLib: true };
  write('tsconfig.json', JSON.stringify({ compilerOptions: options, include: ['src'] }));
  const filePaths = [
    write(
      'src/Button.tsx',
      'export function Button(props: { label: string; tone?: string }) {\n  return props.label;\n}',
    ),
    write(
      'src/Card.tsx',
      'import { Button } from \'./Button\';\nexport function Card() {\n  return <Button label="Open" tone="loud" />;\n}',
    ),
  ];
  write(
    'src/Button.stories.tsx',
    [
      "import { Button } from './Button';",
      "export default { title: 'Atoms/Button', component: Button, args: { label: 'Go' } };",
      "export const Primary = { args: { tone: 'loud' } };",
      'export const Inline = { render: () => <Button label="Inline" /> };',
    ].join('\n'),
  );
  const extraction = await extractReactComponents(filePaths, undefined, { projectRoot: root });
  db = session.openPipelineDb(join(root, 'fixture.sqlite'));
  const { sessionId } = session.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const stepId = session.createStep(db, sessionId, 'analyze extract', {});
  const components = structuredClone(extraction.components);
  session.storeRawComponents(db, sessionId, components);
  const result = await captureComposeAndPublishExtractionSource(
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
    { storageDirectory: join(root, 'captured-source-records') },
  );
  buttonIndex = extraction.components.findIndex((component) => component.name === 'Button');
  extracted = extraction.components;
  fixtureSessionId = sessionId;
  evidence = join(root, 'evidence');
  mkdirSync(evidence);
  writeIndexedEvidence({
    directory: evidence,
    input: { components: extraction.components },
    savedSource: { dbPath: join(root, 'fixture.sqlite'), sessionId, handle: result.sourceEvidenceHandle! },
  });
});
afterAll(() => {
  db?.close();
  rmSync(root, { recursive: true, force: true });
});

it('component_usages pages usage locations of one component', () => {
  const page = read({ op: 'component_usages', pointer: button(), limit: 1 });
  expect(page.total).toBeGreaterThan(0);
  expect(page.entries).toHaveLength(1);
  expect(page.entries[0]).toMatchObject({ evidenceKind: 'usage', canonicalPath: expect.any(String) });
});

it('component_usages leaves story files out unless includeStories is true', () => {
  const paths = (includeStories?: boolean) =>
    read({
      op: 'component_usages',
      pointer: button(),
      limit: 50,
      ...(includeStories === undefined ? {} : { includeStories }),
    }).entries.map((entry: { canonicalPath: string }) => entry.canonicalPath.slice(root.length + 1));
  expect([...new Set(paths())]).toEqual(['src/Button.tsx', 'src/Card.tsx']);
  expect(paths(false)).toEqual(paths());
  expect([...new Set(paths(true))]).toEqual(['src/Button.stories.tsx', 'src/Button.tsx', 'src/Card.tsx']);
});

it('component_stories requires explicit includeStories and pages story rows', () => {
  expect(() => read({ op: 'component_stories', pointer: button() })).toThrow('includeStories true');
  const page = read({ op: 'component_stories', pointer: button(), includeStories: true, limit: 1 });
  expect(page).toMatchObject({ offset: 0, nextOffset: 1, entries: [{ evidenceKind: 'story', title: 'Atoms/Button' }] });
  expect(page.total).toBe(3);
});

it('read_location resolves an evidence ordinal to its path, lines and snippet', () => {
  const usage = read({ op: 'component_usages', pointer: button() }).entries.find(
    (entry: { displayPath?: string; canonicalPath: string; startLine: number }) =>
      entry.canonicalPath.endsWith('Card.tsx') && entry.startLine === 3,
  );
  const location = read({ op: 'read_location', ordinal: usage.evidenceOrdinal });
  expect(location).toMatchObject({ evidenceKind: 'usage', path: 'src/Card.tsx', startLine: 3 });
  expect(location.snippet.text).toContain('<Button label="Open"');
  const story = read({ op: 'component_stories', pointer: button(), includeStories: true }).entries.at(-1);
  expect(read({ op: 'read_location', ordinal: story.evidenceOrdinal })).toMatchObject({
    evidenceKind: 'story',
    startLine: 4,
  });
  expect(() => read({ op: 'read_location', ordinal: 1e6 })).toThrow('Unknown evidence ordinal');
});

it('prop_evidence returns story values for one input and requires includeStories', () => {
  expect(() => read({ op: 'prop_evidence', pointer: button(), name: 'tone' })).toThrow('includeStories true');
  const page = read({ op: 'prop_evidence', pointer: button(), name: 'tone', includeStories: true });
  expect(page.entries).toEqual([expect.objectContaining({ entry: 'story', story: 'Primary', value: 'loud' })]);
});

it('find_symbol pages components under one exact name', () => {
  const page = read({ op: 'find_symbol', name: 'Card' });
  expect(page.entries).toEqual([
    expect.objectContaining({ role: 'definition', file: expect.objectContaining({ kind: 'full' }) }),
  ]);
  expect(read({ op: 'find_symbol', name: 'Missing' })).toMatchObject({ total: 0, entries: [] });
});

it('candidates returns the representation candidates stored at extraction', () => {
  const component = extracted[buttonIndex]!;
  const componentId = deriveComponentId(component.name, component.source);
  const rows = db
    .prepare(
      'SELECT name, representation_candidates_json, source_defaults_json FROM raw_props WHERE session_id = ? AND component_id = ?',
    )
    .all(fixtureSessionId, componentId) as Array<{
    name: string;
    representation_candidates_json: string | null;
    source_defaults_json: string | null;
  }>;
  const opened = openCapturedSource(db, fixtureSessionId);
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  const capture = opened.authority.readBoundedRecord({ ref: opened.authority.handle.rootRecordId }) as {
    capture: SourceCapture;
  };
  opened.authority.close();
  const files = capturedSourceTypeGraphFiles(capture.capture.files);
  expect(rows.map(({ name }) => name).sort()).toEqual(['label', 'tone']);
  for (const { name, representation_candidates_json, source_defaults_json } of rows) {
    const stored = JSON.parse(representation_candidates_json!);
    expect(stored).not.toHaveProperty('logicalGraph');
    const result = read({ op: 'candidates', pointer: button(), name });
    expect(result.logicalGraph.nodes.length).toBeGreaterThan(0);
    expect(result).toEqual(
      expandRepresentationCandidates(
        stored,
        source_defaults_json === null ? null : JSON.parse(source_defaults_json),
        componentId,
        name,
        loadPropSourceGraph(db, fixtureSessionId, componentId, name, files)!,
      ),
    );
  }
  expect(() => read({ op: 'candidates', pointer: button(), name: 'missing' })).toThrow(
    'Expected one exact source input',
  );
});

it('candidates asks for a re-run when the session was extracted before candidates were stored', () => {
  const component = extracted[buttonIndex]!;
  const key = [fixtureSessionId, deriveComponentId(component.name, component.source), 'label'] as const;
  const select = 'SELECT representation_candidates_json AS stored FROM raw_props';
  const where = ' WHERE session_id = ? AND component_id = ? AND name = ?';
  const { stored } = db.prepare(select + where).get(...key) as { stored: string };
  db.prepare('UPDATE raw_props SET representation_candidates_json = NULL' + where).run(...key);
  try {
    expect(() => read({ op: 'candidates', pointer: button(), name: 'label' })).toThrow(
      'Representation candidates were not stored for this input; re-run extraction',
    );
  } finally {
    db.prepare('UPDATE raw_props SET representation_candidates_json = ?' + where).run(stored, ...key);
  }
});

it('candidates asks for a re-run when the session predates stored source graphs', () => {
  const component = extracted[buttonIndex]!;
  const key = [fixtureSessionId, deriveComponentId(component.name, component.source), 'label'] as const;
  const where = ' WHERE session_id = ? AND component_id = ? AND name = ?';
  const { stored, root } = db
    .prepare('SELECT representation_candidates_json AS stored, source_root_id AS root FROM raw_props' + where)
    .get(...key) as { stored: string; root: string };
  db.prepare('UPDATE raw_props SET representation_candidates_json = NULL, source_root_id = NULL' + where).run(...key);
  try {
    expect(() => read({ op: 'candidates', pointer: button(), name: 'label' })).toThrow(
      'Source graph unavailable for this input; re-run extraction if this session predates stored source graphs',
    );
  } finally {
    db.prepare('UPDATE raw_props SET representation_candidates_json = ?, source_root_id = ?' + where).run(
      stored,
      root,
      ...key,
    );
  }
});
