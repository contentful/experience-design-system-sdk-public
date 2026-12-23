import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureComposeAndPublishExtractionSource } from '../../../src/steps/extraction/source-evidence/capture-compose-and-publish.js';
import * as session from '../../../src/persistence/src/session/repositories/db.js';
import { deriveComponentId } from '../../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { extractReactComponents } from '../../../src/steps/extraction/src/framework-adapters/react/extractor.js';

const COMPONENTS: Record<string, string[]> = {
  Hero: ['  title: string;', '  cta: Cta;'],
  Banner: ['  cta: Cta;'],
  Card: [
    "  promo: { kind: 'promo'; headline: string; link: { href: string; tracking: { campaign: string } } };",
    '  author: { name: string; avatar: { src: string; meta: { alt: string } } };',
  ],
  Media: [
    "  media: { kind: 'video'; video: { src: string; meta: { title: string } } } | { kind: 'image'; image: { src: string; meta: { alt: string } } };",
  ],
};

export interface ModelProject {
  root: string;
  dbPath: string;
  sessionId: string;
  id(name: string): string;
  remove(): void;
}

export async function createModelProject(
  prefix: string,
  extraComponents: Record<string, string[]> = {},
): Promise<ModelProject> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const file = (name: string) => join(root, 'src', name);
  mkdirSync(join(root, 'src'));
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { strict: true, jsx: 'preserve', module: 'ESNext', moduleResolution: 'Bundler', noLib: true },
      include: ['src'],
    }),
  );
  writeFileSync(
    file('shapes.ts'),
    'export interface Cta { label: string; link: { href: string; tracking: { campaign: string } } }\n',
  );
  const components = { ...COMPONENTS, ...extraComponents };
  for (const [name, props] of Object.entries(components))
    writeFileSync(
      file(`${name}.tsx`),
      [
        "import type { Cta } from './shapes';",
        `export interface ${name}Props {`,
        ...props,
        '}',
        `export function ${name}(props: ${name}Props) {`,
        '  return <section>{JSON.stringify(props)}</section>;',
        '}',
      ].join('\n'),
    );
  const filePaths = [...Object.keys(components).map((name) => file(`${name}.tsx`)), file('shapes.ts')];
  const extraction = await extractReactComponents(filePaths, undefined, { projectRoot: root });
  mkdirSync(join(root, 'home'));
  const dbPath = join(root, 'home', 'pipeline.db');
  const db = session.openPipelineDb(dbPath);
  const sessionId = session.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  const stepId = session.createStep(db, sessionId, 'analyze extract', {});
  session.storeRawComponents(db, sessionId, extraction.components);
  await captureComposeAndPublishExtractionSource(
    db,
    {
      sessionId,
      stepId,
      components: extraction.components,
      captureRequest: {
        projectRoot: root,
        filePaths,
        inventory: extraction.sourceInventory,
        compilerSources: extraction.compilerSources,
        components: extraction.components.map((component) => ({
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
  return {
    root,
    dbPath,
    sessionId,
    id: (name) => deriveComponentId(name, file(`${name}.tsx`)),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}
