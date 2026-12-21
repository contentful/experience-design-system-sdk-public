import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureComposeAndPublishExtractionSource } from '../../../../../src/steps/extraction/source-evidence/capture-compose-and-publish.js';
import { openCapturedSource } from '../../../../../src/persistence/src/session/repositories/source-evidence-store/reader.js';
import * as session from '../../../../../src/persistence/src/session/repositories/db.js';
import { deriveComponentId } from '../../../../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { extractReactComponents } from '../../../../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { buildComponentEvidence } from '../../../../../src/agents/prompts/helpers/build-component-evidence.js';

let root: string;
let filePaths: string[];
let extraction: Awaited<ReturnType<typeof extractReactComponents>>;
const write = (path: string, text: string) => {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), text);
  return join(root, path);
};

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'story-evidence-')));
  const options = { jsx: 'preserve', module: 'ESNext', moduleResolution: 'Bundler', noLib: true };
  write(
    'tsconfig.json',
    JSON.stringify({
      files: [],
      references: [{ path: './app.json' }, { path: './stories.json' }, { path: './legacy.json' }],
    }),
  );
  write('app.json', JSON.stringify({ compilerOptions: options, include: ['src'], exclude: ['**/*.stories.tsx'] }));
  write('stories.json', JSON.stringify({ compilerOptions: options, include: ['src'] }));
  write('legacy.json', JSON.stringify({ compilerOptions: { ...options, strict: true }, include: ['legacy'] }));
  filePaths = [
    write('src/Button.tsx', 'export function Button(props: { label: string; tone?: string }) { return props.label; }'),
  ];
  write(
    'src/Button.stories.tsx',
    [
      "import { Button } from './Button';",
      "const meta = { title: 'Atoms/Button', component: Button, args: { label: 'Go' }, decorators: [] };",
      'export default meta;',
      "export const Primary = { name: 'Main', args: { tone: 'loud' } };",
      'export const Inline = { render: () => <Button label="Inline" tone={\'soft\'} /> };',
    ].join('\n'),
  );
  write(
    'legacy/Button.stories.tsx',
    "import { Button } from '../src/Button'; export default { component: Button }; export const Old = {};",
  );
  extraction = await extractReactComponents(filePaths, undefined, { projectRoot: root });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('story evidence', () => {
  it('collects story usages from the component program without making stories components', () => {
    expect(extraction.components.map((component) => component.name)).toEqual(['Button']);
    const evidence = extraction.components[0]!.componentFacts!.storyEvidence!;
    expect(evidence.files).toEqual([
      expect.objectContaining({
        path: join(root, 'src/Button.stories.tsx'),
        title: 'Atoms/Button',
        meta: true,
        args: { label: 'Go' },
        decorators: 0,
      }),
    ]);
    expect(evidence.stories.map((story) => [story.exportName, story.name, story.args])).toEqual([
      ['Primary', 'Main', { tone: 'loud' }],
      ['Inline', null, {}],
    ]);
    expect(evidence.usages).toEqual([
      expect.objectContaining({ kind: 'jsx', story: 'Inline', props: { label: 'Inline', tone: 'soft' } }),
    ]);
    expect(extraction.compilerSources!.some((source) => source.path.endsWith('.stories.tsx'))).toBe(false);
    expect(extraction.extractionDiagnostics!.reads?.some((read) => read.path.endsWith('.stories.tsx'))).toBe(false);
    expect(extraction.extractionDiagnostics!.modules.filter((item) => item.specifier === 'story-evidence')).toEqual([
      {
        specifier: 'story-evidence',
        fromPath: join(root, 'legacy/Button.stories.tsx'),
        outcome: 'unavailable',
        reason: 'story-compiler-options-differ',
      },
    ]);
    expect(buildComponentEvidence(extraction.components, 'caller-provided')[0]!.facts).not.toHaveProperty(
      'storyEvidence',
    );
  });

  it('stores story rows separately and returns them only when included', async () => {
    const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'story-evidence-session-')));
    const db = session.openPipelineDb(join(directory, 'fixture.sqlite'));
    try {
      const { sessionId } = session.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      const stepId = session.createStep(db, sessionId, 'analyze extract', {});
      const components = structuredClone(extraction.components);
      session.storeRawComponents(db, sessionId, components, {
        extractionDiagnostics: extraction.extractionDiagnostics,
      });
      const componentId = deriveComponentId(components[0]!.name, components[0]!.source);
      const options = { storageDirectory: join(directory, 'artifacts') };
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
            components: [{ componentId, name: components[0]!.name, sourcePath: components[0]!.sourcePath }],
          },
          scannedFiles: filePaths.map((path) => relative(root, path)),
          extractionDiagnostics: extraction.extractionDiagnostics,
        },
        options,
      );
      const opened = openCapturedSource(db, sessionId, result.sourceEvidenceHandle, options);
      if (opened.readiness !== 'ready') throw new Error(opened.reason);
      try {
        expect(opened.authority.ownerEvidence(componentId)).toEqual({
          entries: [],
          offset: 0,
          total: 0,
          nextOffset: null,
        });
        const included = opened.authority.ownerEvidence(componentId, 0, 2, { includeStories: true });
        expect(included.total).toBe(3);
        expect(included.nextOffset).toBe(2);
        expect(included.entries.map((entry) => [entry.evidenceKind, entry.entry, entry.title])).toEqual([
          ['story', 'story', 'Atoms/Button'],
          ['story', 'story', 'Atoms/Button'],
        ]);
        expect(opened.authority.ownerEvidence(componentId, 2, 2, { includeStories: true }).entries).toEqual([
          expect.objectContaining({
            evidenceKind: 'story',
            entry: 'usage',
            kind: 'jsx',
            path: join(root, 'src/Button.stories.tsx'),
          }),
        ]);
      } finally {
        opened.authority.close();
      }
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
