import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { captureComposeAndPublishExtractionSource } from '../../src/steps/extraction/source-evidence/capture-compose-and-publish.js';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { extractReactComponents } from '../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { readCommand } from '../../src/source-evidence/indexed-evidence/read-command.js';
import { openCapturedSource } from '../../src/persistence/src/session/repositories/source-evidence-store/reader.js';
import type { SourceTypeGraphFiles } from '../../src/persistence/src/session/repositories/source-type-graphs.js';
import { saveModelSelection } from '../../src/persistence/src/session/repositories/model-selections.js';
import { loadStoredPropSource } from '../../src/persistence/src/session/repositories/representation-candidates.js';

let root: string;
let dbPath: string;
let sessionId: string;
const file = (name: string) => join(root, 'src', name);
const id = (name: string) => deriveComponentId(name, file(`${name}.tsx`));

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'session-model-read-')));
  mkdirSync(join(root, 'src'));
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { jsx: 'preserve', module: 'ESNext', moduleResolution: 'Bundler', noLib: true },
      include: ['src'],
    }),
  );
  writeFileSync(
    file('shapes.ts'),
    [
      'export interface Link {',
      '  href: string;',
      '  external?: boolean;',
      '  tracking: { campaign: string };',
      '}',
      'export interface Cta {',
      '  label: string;',
      '  link: Link;',
      '}',
    ].join('\n'),
  );
  for (const name of ['Hero', 'Banner'])
    writeFileSync(
      file(`${name}.tsx`),
      [
        "import type { Cta } from './shapes';",
        `export interface ${name}Props {`,
        '  title: string;',
        '  cta: Cta;',
        '  image?: { src: string; alt: string };',
        '}',
        `export function ${name}(props: ${name}Props) {`,
        '  return <section><h1>{props.title}</h1><a href={props.cta.link.href}>{props.cta.label}</a></section>;',
        '}',
      ].join('\n'),
    );
  writeFileSync(
    file('Media.tsx'),
    [
      'export interface MediaProps {',
      "  media: { kind: 'video'; video: { src: string; meta: { title: string } } } | { kind: 'image'; image: { src: string; meta: { alt: string } } };",
      '}',
      'export function Media(props: MediaProps) {',
      '  return <figure>{props.media.kind}</figure>;',
      '}',
    ].join('\n'),
  );
  const filePaths = ['Hero.tsx', 'Banner.tsx', 'Media.tsx', 'shapes.ts'].map(file);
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

function withDb<T>(run: (db: DatabaseSync, files: SourceTypeGraphFiles) => T): T {
  const db = session.openPipelineDb(dbPath);
  const opened = openCapturedSource(db, sessionId);
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  try {
    return run(db, {
      fileById: (fileId) => opened.authority.fileById(fileId),
      bindLocation: (location) => opened.authority.bindLocation(location),
    });
  } finally {
    opened.authority.close();
    db.close();
  }
}

const modelCandidate = (name: string): string =>
  withDb((db, files) =>
    loadStoredPropSource(db, sessionId, files, id(name), 'cta').stored.candidates.find(
      (candidate) => candidate.strategy === 'component-model',
    ),
  )!.id;

describe('model by component id and input', () => {
  it('derives the plan of a nested record: an outer model with a required slot for the inner one', () => {
    const { json, exitCode } = read(['model', id('Hero'), 'cta']);
    expect(exitCode).toBe(0);
    expect(json).toMatchObject({ id: id('Hero'), name: 'cta', candidateId: modelCandidate('Hero'), selected: false });
    expect(json.models).toHaveLength(2);
    const [outer, inner] = json.models;
    expect(json.plan.attachment.definition.$allowedComponents).toEqual([outer.key]);
    expect(Object.keys(outer.fields)).toEqual(['label']);
    expect(Object.values(outer.slots)).toEqual([
      expect.objectContaining({ $required: true, $allowedComponents: [inner.key] }),
    ]);
    expect(inner.fields).toMatchObject({
      href: { $type: 'string' },
      external: { $type: 'boolean' },
      tracking: { $type: 'record', $fields: { campaign: { $type: 'string' } } },
    });
    const landing = json.sourceNodes.map(
      (node: { path: Array<{ key: string }>; disposition: string; componentKey: string; field?: string }) => [
        node.path.map((segment) => segment.key).join('.'),
        node.disposition,
        node.componentKey,
        node.field,
      ],
    );
    expect(landing).toEqual([
      ['cta', 'model', outer.key, undefined],
      ['cta.label', 'native-field', outer.key, 'label'],
      ['cta.link', 'model', inner.key, undefined],
      ['cta.link.href', 'native-field', inner.key, 'href'],
      ['cta.link.external', 'native-field', inner.key, 'external'],
      ['cta.link.tracking', 'native-field', inner.key, 'tracking'],
      ['cta.link.tracking.campaign', 'native-field', inner.key, 'tracking'],
    ]);
    expect(json.plan).not.toHaveProperty('sourceModel');
  });

  it('says which branch of a union of nested records each node lands in', () => {
    const json = read(['model', id('Media'), 'media']).json;
    const [selection] = json.plan.branchSelections;
    expect(selection).toMatchObject({ discriminator: 'kind', slot: 'variant' });
    expect(selection.branches.map((branch: { tag: string }) => branch.tag)).toEqual(['video', 'image']);
    const branchRoots = json.sourceNodes.filter((node: { variant?: unknown }) => node.variant);
    expect(branchRoots.map((node: { variant: { componentKey: string } }) => node.variant.componentKey)).toEqual(
      selection.branches.map((branch: { modelKey: string }) => branch.modelKey),
    );
    expect(json.sourceNodes.every((node: { readonly: unknown }) => typeof node.readonly === 'boolean')).toBe(true);
  });

  it('refuses an input that a native property holds', () => {
    expect(read(['model', id('Hero'), 'image']).json.error).toBe(
      'No model for this input: its stored candidates offer native only',
    );
    expect(read(['model', id('Hero'), 'missing']).json.error).toBe('Expected one exact source input');
    expect(read(['model', 'nope', 'cta']).json.error).toContain('Unknown component id: nope');
    expect(read(['model', id('Hero')]).exitCode).toBe(1);
  });

  it('keeps one model per owner for the same nested shape', () => {
    const hero = read(['model', id('Hero'), 'cta']).json;
    const banner = read(['model', id('Banner'), 'cta']).json;
    const keys = (plan: { models: Array<{ key: string }> }) => plan.models.map((model) => model.key);
    expect(keys(hero)).toHaveLength(2);
    expect(keys(banner).filter((key: string) => keys(hero).includes(key))).toEqual([]);
    expect(hero.plan.id).not.toBe(banner.plan.id);
  });

  it('applies a saved selection with renames and edits on read', () => {
    const [outer, inner] = read(['model', id('Hero'), 'cta']).json.models;
    withDb((db, files) =>
      saveModelSelection(db, sessionId, files, id('Hero'), 'cta', {
        candidateId: modelCandidate('Hero'),
        renames: { [outer.originalKey]: 'HeroCta', [inner.originalKey]: 'HeroCtaLink' },
        edits: {
          [inner.originalKey]: {
            $type: 'component',
            $description: 'Where the call to action goes',
            $properties: inner.fields,
          },
        },
      }),
    );
    const json = read(['model', id('Hero'), 'cta']).json;
    expect(json.selected).toBe(true);
    expect(json.models.map((model: { key: string }) => model.key)).toEqual(['HeroCta', 'HeroCtaLink']);
    expect(json.models[1].description).toBe('Where the call to action goes');
    expect(Object.values(json.models[0].slots)).toEqual([
      expect.objectContaining({ $allowedComponents: ['HeroCtaLink'] }),
    ]);
    expect(json.plan.attachment.definition.$allowedComponents).toEqual(['HeroCta']);
    const stored = withDb((db) =>
      db.prepare('SELECT * FROM model_selections WHERE session_id = ? AND component_id = ?').all(sessionId, id('Hero')),
    );
    expect(stored).toHaveLength(1);
    expect(Object.keys(stored[0]!)).toEqual([
      'session_id',
      'component_id',
      'prop_name',
      'candidate_id',
      'edits_json',
      'renames_json',
    ]);
  });

  it('rejects a selection that the stored candidates or the derived plan do not admit', () => {
    const save = (name: string, selection: Parameters<typeof saveModelSelection>[5]) =>
      withDb((db, files) => saveModelSelection(db, sessionId, files, id('Banner'), name, selection));
    expect(() => save('cta', { candidateId: 'forged' })).toThrow(
      'Selection does not name the stored model candidate of this input',
    );
    expect(() => save('image', { candidateId: 'forged' })).toThrow(
      'No model for this input: its stored candidates offer native only',
    );
    expect(() => save('cta', { candidateId: modelCandidate('Banner'), renames: { Unknown: 'X' } })).toThrow(
      'Edited model identity has no exact source owner',
    );
    expect(read(['model', id('Banner'), 'cta']).json.selected).toBe(false);
  });

  it('refuses stored candidates that offer a model beside native', () => {
    withDb((db) => {
      const row = db
        .prepare(
          'SELECT representation_candidates_json AS json FROM raw_props WHERE session_id = ? AND component_id = ? AND name = ?',
        )
        .get(sessionId, id('Banner'), 'image') as { json: string };
      const stored = JSON.parse(row.json) as { candidates: Array<{ id: string; strategy: string }> };
      stored.candidates.push({ id: 'legacy', strategy: 'component-model' });
      db.prepare(
        'UPDATE raw_props SET representation_candidates_json = ? WHERE session_id = ? AND component_id = ? AND name = ?',
      ).run(JSON.stringify(stored), sessionId, id('Banner'), 'image');
    });
    expect(read(['model', id('Banner'), 'image']).json.error).toBe(
      'Stored candidates offer native beside a model; re-run extraction',
    );
  });
});
