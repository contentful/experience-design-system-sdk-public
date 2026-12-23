import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureComposeAndPublishExtractionSource } from '../../../src/steps/extraction/source-evidence/capture-compose-and-publish.js';
import * as session from '../../../src/persistence/src/session/repositories/db.js';
import { deriveComponentId } from '../../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { extractReactComponents } from '../../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { readCommand } from '../../../src/source-evidence/indexed-evidence/read-command.js';
import { openCapturedSource } from '../../../src/persistence/src/session/repositories/source-evidence-store/reader.js';
import {
  deriveModelPlan,
  saveModelSelection,
} from '../../../src/persistence/src/session/repositories/model-selections.js';
import {
  runModelExploration,
  type ModelExplorationRequest,
} from '../../../src/steps/models/src/services/run-model-exploration.js';
import type { InvokeAgentOptions } from '../../../src/agents/types/invoker.js';

let root: string;
let dbPath: string;
let sessionId: string;
const file = (name: string) => join(root, 'src', name);
const id = (name: string) => deriveComponentId(name, file(`${name}.tsx`));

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

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'model-exploration-')));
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
  for (const [name, props] of Object.entries(COMPONENTS))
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
  const filePaths = [...Object.keys(COMPONENTS).map((name) => file(`${name}.tsx`)), file('shapes.ts')];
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

interface ModelRead {
  models: Array<{ originalKey: string; fields: Record<string, unknown>; slots: Record<string, unknown> }>;
}

const READ_ENV = ['EDS_SESSION_ID', 'EDS_PIPELINE_DB_PATH', 'EDS_AGENT_CALL_ID'] as const;

function readAs(env: Readonly<Record<string, string>> | undefined, args: string[]): string {
  const saved = READ_ENV.map((name) => process.env[name]);
  for (const name of READ_ENV) process.env[name] = env?.[name] ?? '';
  try {
    return readCommand(args).stdout;
  } finally {
    READ_ENV.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
}

type Reply = (assignment: { component: string; inputs: Array<{ name: string }> }, attempt: number) => string | null;

function stubAgent(reply: Reply = () => null) {
  const prompts: string[] = [];
  const options: InvokeAgentOptions[] = [];
  const attempts = new Map<string, number>();
  const invoker = {
    invoke: async (call: InvokeAgentOptions) => {
      prompts.push(call.prompt);
      options.push(call);
      const assignment = JSON.parse(/Assignment \(JSON\):\n```json\n(.*)\n```/.exec(call.prompt)![1]!) as {
        componentId: string;
        component: string;
        inputs: Array<{ name: string }>;
      };
      const attempt = (attempts.get(assignment.componentId) ?? 0) + 1;
      attempts.set(assignment.componentId, attempt);
      const custom = reply(assignment, attempt);
      const lines =
        custom ??
        assignment.inputs
          .flatMap((input) => {
            const read = JSON.parse(readAs(call.env, ['model', assignment.componentId, input.name])) as ModelRead;
            return read.models.map((model, index) =>
              JSON.stringify({
                tool: 'name_model',
                input: input.name,
                modelKey: model.originalKey,
                name: `${assignment.component}${input.name[0]!.toUpperCase()}${input.name.slice(1)}${index || ''}`,
                description: `Data for ${input.name}.`,
                fields: Object.fromEntries(
                  Object.keys(model.fields).map((name) => [
                    name,
                    { category: name === 'href' ? 'design' : 'content', description: `The ${name}.` },
                  ]),
                ),
                slots: Object.fromEntries(Object.keys(model.slots).map((name) => [name, `The ${name}.`])),
              }),
            );
          })
          .join('\n');
      return { exitCode: 0, stdout: lines, stderr: '', timedOut: false };
    },
    checkAuth: async () => 'ok' as const,
  };
  return { invoker, prompts, options };
}

async function explore(
  acceptedNames: string[],
  invoker: ModelExplorationRequest['invoker'],
  seed?: (db: DatabaseSync, files: ModelExplorationRequest['files']) => void,
) {
  const db = session.openPipelineDb(dbPath);
  db.exec('DELETE FROM model_selections');
  const opened = openCapturedSource(db, sessionId);
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  const files = {
    fileById: (fileId: string) => opened.authority.fileById(fileId),
    bindLocation: opened.authority.bindLocation.bind(opened.authority),
  } as ModelExplorationRequest['files'];
  try {
    seed?.(db, files);
    const result = await runModelExploration({
      db,
      dbPath,
      sessionId,
      acceptedIds: acceptedNames.map(id),
      files,
      invoker,
      agent: 'claude',
      readCommand: 'node /opt/eds/read.mjs',
    });
    return { result, db, files, close: () => (opened.authority.close(), db.close()) };
  } catch (error) {
    opened.authority.close();
    db.close();
    throw error;
  }
}

const rows = (db: DatabaseSync) =>
  db
    .prepare('SELECT component_id, prop_name, renames_json, edits_json FROM model_selections ORDER BY component_id')
    .all() as Array<{ component_id: string; prop_name: string; renames_json: string; edits_json: string }>;

describe('model exploration after scope', () => {
  it('names every model of the accepted inputs and stores one selection per input', async () => {
    const agent = stubAgent();
    const run = await explore(['Hero', 'Card', 'Media'], agent.invoker);
    try {
      expect(run.result).toMatchObject({ explored: 4, held: 0, warnings: [] });
      expect(agent.prompts).toHaveLength(3);
      const stored = rows(run.db);
      expect(stored.map((row) => [row.component_id, row.prop_name]).sort()).toEqual(
        [
          [id('Card'), 'author'],
          [id('Card'), 'promo'],
          [id('Hero'), 'cta'],
          [id('Media'), 'media'],
        ].sort(),
      );
      expect(stored.some((row) => row.component_id === id('Banner'))).toBe(false);
      const hero = deriveModelPlan(run.db, sessionId, run.files, id('Hero'), 'cta');
      expect(hero.selected).toBe(true);
      expect(hero.plan.models.map((model) => model.key)).toEqual(['HeroCta', 'HeroCta1']);
      expect(hero.plan.models[0]!.entry.$properties.label).toMatchObject({ $description: 'The label.' });
      expect(hero.plan.models[1]!.entry.$properties.href).toMatchObject({ $category: 'design' });
      const promo = deriveModelPlan(run.db, sessionId, run.files, id('Card'), 'promo');
      expect(Object.keys(promo.plan.models[0]!.entry.$properties)).not.toContain('kind');
      expect(promo.plan.mappings.find((mapping) => mapping.path.at(-1)?.key === 'kind')).toMatchObject({
        disposition: 'reconstruction',
        reconstruction: { kind: 'fixed-value', value: 'promo' },
      });
      expect(agent.options.every((call) => call.readCommand === 'node /opt/eds/read.mjs')).toBe(true);
      expect(agent.options[0]!.env).toMatchObject({ EDS_SESSION_ID: sessionId, EDS_PIPELINE_DB_PATH: dbPath });
      const reads = run.db.prepare("SELECT call_id FROM agent_reads WHERE op = 'model'").all() as Array<{
        call_id: string;
      }>;
      expect(reads.length).toBeGreaterThanOrEqual(4);
      expect(reads.every((read) => read.call_id.startsWith('model-component:'))).toBe(true);
      expect(agent.prompts[0]).toContain('READ model COMPONENT_ID');
    } finally {
      run.close();
    }
  });

  it('retries a rejected reply and then holds the inputs without failing the run', async () => {
    const agent = stubAgent((assignment, attempt) =>
      assignment.component === 'Hero' || attempt === 1 ? '{"tool":"name_model","input":"nope"}' : null,
    );
    const run = await explore(['Hero', 'Media'], agent.invoker);
    try {
      expect(run.result).toMatchObject({ explored: 1, held: 1 });
      expect(run.result.warnings).toEqual([expect.stringMatching(/^Hero: models held without names: /)]);
      expect(agent.prompts.filter((prompt) => prompt.includes('Your previous reply was rejected'))).toHaveLength(2);
      expect(rows(run.db).map((row) => row.component_id)).toEqual([id('Media')]);
    } finally {
      run.close();
    }
  });

  it('skips an input whose stored candidates offer native beside a model, with a warning', async () => {
    const db = session.openPipelineDb(dbPath);
    const row = db
      .prepare(
        'SELECT representation_candidates_json AS json FROM raw_props WHERE session_id = ? AND component_id = ? AND name = ?',
      )
      .get(sessionId, id('Hero'), 'cta') as { json: string };
    const stored = JSON.parse(row.json) as { candidates: Array<{ id: string; strategy: string }> };
    const stale = { ...stored, candidates: [{ id: 'native-1', strategy: 'native' }, ...stored.candidates] };
    const update = db.prepare(
      'UPDATE raw_props SET representation_candidates_json = ? WHERE session_id = ? AND component_id = ? AND name = ?',
    );
    update.run(JSON.stringify(stale), sessionId, id('Hero'), 'cta');
    db.close();
    const agent = stubAgent();
    try {
      const run = await explore(['Hero', 'Media'], agent.invoker);
      try {
        expect(run.result).toMatchObject({ explored: 1, held: 1 });
        expect(run.result.warnings).toEqual([
          'Hero.cta: model skipped: Stored candidates offer native beside a model; re-run extraction',
        ]);
        expect(agent.prompts).toHaveLength(1);
      } finally {
        run.close();
      }
    } finally {
      const restore = session.openPipelineDb(dbPath);
      restore
        .prepare(
          'UPDATE raw_props SET representation_candidates_json = ? WHERE session_id = ? AND component_id = ? AND name = ?',
        )
        .run(row.json, sessionId, id('Hero'), 'cta');
      restore.close();
    }
  });

  it("keeps the user's saved rename and edits over the explorer's", async () => {
    const run = await explore(['Hero'], stubAgent().invoker, (db, files) => {
      const { candidateId, plan } = deriveModelPlan(db, sessionId, files, id('Hero'), 'cta');
      const [outer] = plan.models;
      const entry = structuredClone(outer!.entry);
      delete entry.$model;
      for (const slot of Object.values(entry.$slots ?? {})) if (slot.$modelBinding) slot.$modelBinding.planId = '';
      entry.$description = 'Written by the user.';
      saveModelSelection(db, sessionId, files, id('Hero'), 'cta', {
        candidateId,
        renames: { [outer!.originalKey]: 'UserCta' },
        edits: { [outer!.originalKey]: entry },
      });
    });
    try {
      const { plan } = deriveModelPlan(run.db, sessionId, run.files, id('Hero'), 'cta');
      expect(plan.models.map((model) => model.key)).toEqual(['UserCta', 'HeroCta1']);
      expect(plan.models[0]!.entry.$description).toBe('Written by the user.');
      expect(plan.models[1]!.entry.$description).toBe('Data for cta.');
    } finally {
      run.close();
    }
  });

  it('runs no agent when nothing accepted offers a model', async () => {
    const agent = stubAgent();
    const run = await explore([], agent.invoker);
    try {
      expect(run.result).toEqual({ explored: 0, held: 0, warnings: [], promptChars: [] });
      expect(agent.prompts).toEqual([]);
    } finally {
      run.close();
    }
  });
});
