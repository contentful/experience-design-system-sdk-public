import type { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCDF } from '@contentful/experience-design-system-types';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import {
  deriveGenerationModels,
  deriveModelPlan,
  loadModelInputs,
  saveModelSelection,
} from '../../src/persistence/src/session/repositories/model-selections.js';
import { openCapturedSource } from '../../src/persistence/src/session/repositories/source-evidence-store/reader.js';
import { boundGraphFiles } from '../../src/persistence/src/session/repositories/source-type-graphs.js';
import { readCommand } from '../../src/source-evidence/indexed-evidence/read-command.js';
import { runGenerateComponentsSession } from '../../src/orchestrators/run-generate-components-session/run-generate-components-session.js';
import type { InvokeAgentOptions } from '../../src/agents/types/invoker.js';
import { createModelProject, type ModelProject } from '../steps/models/model-project.js';

const agent = vi.hoisted(() => ({
  reply: (() => []) as (component: string, attempt: number, env: Record<string, string>) => object[],
  prompts: [] as string[],
}));

vi.mock('../../src/agents/invoker/create-local-cli-agent-invoker.js', () => ({
  createLocalCliAgentInvoker: () => {
    const attempts = new Map<string, number>();
    return {
      invoke: async (options: InvokeAgentOptions) => {
        const component = /^generate (\w+)/.exec(options.purpose ?? '')![1]!;
        const attempt = (attempts.get(component) ?? 0) + 1;
        attempts.set(component, attempt);
        agent.prompts.push(options.prompt);
        const calls = agent.reply(component, attempt, (options.env ?? {}) as Record<string, string>);
        return {
          exitCode: 0,
          stdout: calls.map((call) => JSON.stringify(call)).join('\n'),
          stderr: '',
          timedOut: false,
        };
      },
      checkAuth: async () => 'ok' as const,
    };
  },
}));

let project: ModelProject;
const savedDbPath = process.env.EDS_PIPELINE_DB_PATH;

const READ_ENV = ['EDS_SESSION_ID', 'EDS_PIPELINE_DB_PATH', 'EDS_AGENT_CALL_ID'] as const;

function readRaw(env: Record<string, string>, args: string[]) {
  const saved = READ_ENV.map((name) => process.env[name]);
  for (const name of READ_ENV) process.env[name] = env[name] ?? '';
  try {
    return readCommand(args);
  } finally {
    READ_ENV.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
}

const read = (env: Record<string, string>, args: string[]) =>
  JSON.parse(readRaw(env, args).stdout) as Record<string, unknown>;
const readEnv = () => ({ EDS_SESSION_ID: project.sessionId, EDS_PIPELINE_DB_PATH: project.dbPath });

const component = (description: string) => ({
  tool: 'classify_component',
  description,
  rationale: { description: 'A section.', props: 'Kept every prop.', slots: 'No slots.' },
});
const select = (prop: string, candidateId: string) => ({
  tool: 'classify_prop',
  prop,
  cdf_category: 'content',
  representation_selection: { strategy: 'component-model', candidateId },
  description: `The ${prop}.`,
  reason: 'The model read is selected.',
});
const text = (prop: string) => ({
  tool: 'classify_prop',
  prop,
  cdf_type: 'string',
  cdf_category: 'content',
  required: true,
  description: `The ${prop}.`,
  reason: 'Plain text.',
});

function modelReply(name: string, _attempt: number, env: Record<string, string>): object[] {
  const selection = (prop: string) => {
    const model = read(env, ['model', project.id(name), prop]) as { selected: boolean; candidateId: string };
    return model.selected ? select(prop, model.candidateId) : text(prop);
  };
  if (name === 'Hero') return [component('Hero banner.'), text('title'), selection('cta')];
  if (name === 'Card') return [component('Card.'), selection('promo'), selection('author')];
  return [component(`${name}.`), selection('media')];
}

function withDb<T>(work: (db: DatabaseSync, files: ReturnType<typeof boundGraphFiles>) => T): T {
  const db = session.openPipelineDb(project.dbPath);
  const opened = openCapturedSource(db, project.sessionId);
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  try {
    return work(db, boundGraphFiles(opened.authority));
  } finally {
    opened.authority.close();
    db.close();
  }
}

const generate = (names: string[]) =>
  runGenerateComponentsSession({
    sessionId: project.sessionId,
    acceptedIds: names.map((name) => project.id(name)),
    agent: 'claude',
    promptOverrides: [],
  });

const modelLinks = () =>
  withDb((db) =>
    db
      .prepare(
        "SELECT parent_id, slot_name, child_id FROM component_links WHERE session_id = ? AND kind = 'model' ORDER BY parent_id, slot_name, child_id",
      )
      .all(project.sessionId),
  );

const document = () => withDb((db) => buildCDF(session.loadCDFComponents(db, project.sessionId), []));

async function namedModelProject(): Promise<ModelProject> {
  project = await createModelProject('generation-models-');
  process.env.EDS_PIPELINE_DB_PATH = project.dbPath;
  withDb((db, files) => {
    for (const [name, prop, renames] of [
      ['Hero', 'cta', ['HeroCta', 'HeroCtaLink']],
      ['Card', 'promo', ['CardPromo', 'CardPromoLink']],
      ['Media', 'media', ['MediaItem', 'MediaVideoVariant', 'MediaVideo', 'MediaImageVariant', 'MediaImage']],
    ] as const) {
      const { candidateId, plan } = deriveModelPlan(db, project.sessionId, files, project.id(name), prop);
      saveModelSelection(db, project.sessionId, files, project.id(name), prop, {
        candidateId,
        renames: Object.fromEntries(plan.models.map((model, index) => [model.originalKey, renames[index]!])),
      });
    }
    session.applyScopeDecisions(db, project.sessionId, {
      accepted: ['Hero', 'Card', 'Media'].map((name) => project.id(name)),
      rejected: [project.id('Banner')],
    });
  });
  return project;
}

afterAll(() => {
  if (savedDbPath === undefined) delete process.env.EDS_PIPELINE_DB_PATH;
  else process.env.EDS_PIPELINE_DB_PATH = savedDbPath;
});

describe('generation with named models', () => {
  beforeEach(namedModelProject, 60000);
  afterEach(() => {
    agent.prompts.length = 0;
    project.remove();
  });

  it('turns a selected model prop into a slot, emits its model components and links them', async () => {
    agent.reply = modelReply;
    const result = await generate(['Hero', 'Card', 'Media']);
    expect(result.results.map((entry) => entry.error ?? '')).toEqual(['', '', '']);
    expect(result.allOk).toBe(true);
    expect(agent.prompts[0]).toContain('READ model COMPONENT_ID');
    const doc = document()!;
    expect(doc.Hero).toMatchObject({
      $properties: { title: { $type: 'string' } },
      $slots: { cta: { $allowedComponents: ['HeroCta'], $description: 'The cta.', $required: true } },
    });
    expect((doc.Hero as { $properties: object }).$properties).not.toHaveProperty('cta');
    expect(doc.HeroCta).toMatchObject({ $properties: { label: { $type: 'string' } } });
    expect(doc.HeroCta).toMatchObject({ $slots: { link: { $allowedComponents: ['HeroCtaLink'] } } });
    expect(doc.HeroCtaLink).toMatchObject({ $properties: { href: { $type: 'string' } } });
    expect(Object.keys(doc).filter((key) => key.startsWith('Media'))).toEqual(
      expect.arrayContaining(['Media', 'MediaItem', 'MediaVideo', 'MediaImage']),
    );
    const links = modelLinks() as Array<{ parent_id: string; slot_name: string; child_id: string }>;
    expect(links.filter((link) => link.parent_id === project.id('Hero'))).toEqual([
      { parent_id: project.id('Hero'), slot_name: 'cta', child_id: expect.stringMatching(/^Model_/) },
    ]);
    expect(links).toHaveLength(3);
    const heroModel = links.find((link) => link.parent_id === project.id('Hero'))!.child_id;
    expect(read(readEnv(), ['tree', project.id('Hero')]).down).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'model', slot: 'cta', child: heroModel })]),
    );
    for (const op of ['component', 'source'])
      expect(readRaw(readEnv(), [op, heroModel]).stderr).toContain(`Unknown component id: ${heroModel}`);
  });

  it('validates a draft that selects a named model, without writing it', () => {
    const { candidateId } = read(readEnv(), ['model', project.id('Hero'), 'cta']) as { candidateId: string };
    const draft = (cta: object) =>
      [component('Hero banner.'), text('title'), cta].map((call) => JSON.stringify(call)).join('\n');
    expect(read(readEnv(), ['validate', project.id('Hero'), draft(select('cta', candidateId))])).toMatchObject({
      valid: true,
    });
    expect(read(readEnv(), ['validate', project.id('Hero'), draft(text('cta'))])).toMatchObject({
      valid: false,
      errors: expect.stringContaining('select it with representation_selection'),
    });
    expect(modelLinks()).toEqual([]);
  });

  it('generates a prop whose model was not named as before, with a warning, without blocking the owner', async () => {
    agent.reply = modelReply;
    const result = await generate(['Card']);
    expect(result.allOk).toBe(true);
    expect(result.results[0]!.warnings).toContain("Card: model for 'author' not used: it was not named");
    const doc = document()!;
    expect(doc.Card).toMatchObject({
      $properties: { author: { $type: 'string' } },
      $slots: { promo: { $allowedComponents: ['CardPromo'] } },
    });
  });

  it('produces the same document and links when an unchanged session is generated again', async () => {
    agent.reply = modelReply;
    await generate(['Hero', 'Card', 'Media']);
    const first = JSON.stringify(document());
    const links = modelLinks();
    await generate(['Hero', 'Card', 'Media']);
    expect(JSON.stringify(document())).toBe(first);
    expect(modelLinks()).toEqual(links);
  });

  it('removes the model links when a later run excludes the prop', async () => {
    agent.reply = modelReply;
    await generate(['Hero']);
    agent.reply = () => [
      component('Hero banner.'),
      text('title'),
      { tool: 'exclude_prop', prop: 'cta', reason: 'Not authorable here.' },
    ];
    await generate(['Hero']);
    const links = modelLinks() as Array<{ parent_id: string }>;
    expect(links.some((link) => link.parent_id === project.id('Hero'))).toBe(false);
    expect(document()).not.toHaveProperty('HeroCta');
  });

  it('asks again when a named model prop is classified natively or names another candidate', async () => {
    agent.reply = (_name, attempt) =>
      attempt === 1
        ? [component('Hero banner.'), text('title'), text('cta')]
        : [component('Hero banner.'), text('title'), select('cta', 'not-the-candidate')];
    const result = await generate(['Hero']);
    expect(result.results[0]).toMatchObject({ failed: true, reviewRequired: true });
    expect(agent.prompts[1]).toContain(
      'Property "cta": it has a named model; select it with representation_selection instead of a cdf_type.',
    );
    expect(agent.prompts).toHaveLength(2);
    expect(result.results[0]!.error).toContain('Property "cta": candidateId must be "');
    agent.reply = modelReply;
    expect((await generate(['Hero'])).allOk).toBe(true);
  });

  it.each([
    ['Media', 'state'],
    ['Hero', 'design'],
  ])('sends back a %s model selected in the %s category without failing the run', async (name, category) => {
    agent.reply = (current, attempt, env) =>
      modelReply(current, attempt, env).map((call) =>
        current === name && 'representation_selection' in call ? { ...call, cdf_category: category } : call,
      );
    const result = await generate(['Hero', 'Media']);
    const owner = result.results.find((entry) => entry.componentName === name)!;
    expect(owner).toMatchObject({ failed: true, reviewRequired: true });
    expect(owner.error).toContain('a model selection is a content slot; use cdf_category "content".');
    expect(result.results.find((entry) => entry.componentName !== name)).toMatchObject({ failed: false });
  });

  it('holds the owner for review when its model cannot be attached at commit', async () => {
    let candidateId = '';
    agent.reply = (name, attempt, env) => {
      if (name !== 'Hero') return modelReply(name, attempt, env);
      if (attempt === 1) {
        const model = read(env, ['model', project.id('Hero'), 'cta']) as {
          candidateId: string;
          models: Array<{ originalKey: string }>;
        };
        candidateId = model.candidateId;
        withDb((db) =>
          db.prepare('UPDATE model_selections SET edits_json = ? WHERE session_id = ? AND component_id = ?').run(
            JSON.stringify({
              [model.models[0]!.originalKey]: {
                $type: 'component',
                $properties: { label: { $type: 'boolean', $category: 'content' } },
              },
            }),
            project.sessionId,
            project.id('Hero'),
          ),
        );
      }
      return [component('Hero banner.'), text('title'), select('cta', candidateId)];
    };
    const result = await generate(['Hero', 'Media']);
    const hero = result.results.find((entry) => entry.componentName === 'Hero')!;
    expect(hero).toMatchObject({ failed: true, reviewRequired: true });
    expect(hero.error).toContain("Model for 'cta' cannot be attached");
    expect(result.results.find((entry) => entry.componentName === 'Media')).toMatchObject({ failed: false });
  });

  it('sends back a model selection for a prop whose model was not named', async () => {
    agent.reply = (name, attempt, env) =>
      attempt === 1
        ? [
            component('Card.'),
            select('promo', (read(env, ['model', project.id('Card'), 'promo']) as { candidateId: string }).candidateId),
            select('author', 'any'),
          ]
        : modelReply(name, attempt, env);
    const result = await generate(['Card']);
    expect(result.allOk).toBe(true);
    expect(agent.prompts[1]).toContain(
      'Property "author": it has no named model to select; classify it with a cdf_type instead.',
    );
  });

  it('keeps the model slot out of the stored slots when a reviewed entry is saved back', async () => {
    agent.reply = modelReply;
    await generate(['Hero']);
    const before = JSON.stringify(document());
    withDb((db) => {
      const hero = session.loadCDFComponents(db, project.sessionId, [project.id('Hero')]);
      session.storeCDFComponents(db, project.sessionId, hero);
      const slots = db
        .prepare('SELECT name FROM raw_slots WHERE session_id = ? AND component_id = ?')
        .all(project.sessionId, project.id('Hero'));
      expect(slots).toEqual([]);
    });
    expect(JSON.stringify(document())).toBe(before);
  });
});

describe('generation model derivation', () => {
  beforeEach(async () => {
    project = await createModelProject('generation-model-derive-', {
      Action: ['  action: { label: string; run: () => void };'],
    });
  }, 60000);
  afterEach(() => project.remove());

  const derived = (owner: string, files?: { unavailable: string }) =>
    withDb(
      (db, bound) =>
        deriveGenerationModels(db, project.sessionId, files ?? bound, loadModelInputs(db, project.sessionId)).get(
          project.id(owner),
        )!,
    );
  const name = (owner: string, prop: string) =>
    withDb((db, files) => {
      const { candidateId } = deriveModelPlan(db, project.sessionId, files, project.id(owner), prop);
      saveModelSelection(db, project.sessionId, files, project.id(owner), prop, { candidateId });
    });
  const update = (sql: string, ...values: string[]) =>
    withDb((db) => db.prepare(sql).run(...values, project.sessionId, project.id('Hero')));

  it('derives the plan of a named model', () => {
    name('Hero', 'cta');
    expect(derived('Hero')).toMatchObject({ warnings: [] });
    expect(derived('Hero').plans.get('cta')!.plan.sdkValid).toBe(true);
  });

  it('holds a model whose stored candidates also offer native', () => {
    name('Hero', 'cta');
    const stored = withDb(
      (db) =>
        db
          .prepare(
            "SELECT representation_candidates_json AS json FROM raw_props WHERE session_id = ? AND component_id = ? AND name = 'cta'",
          )
          .get(project.sessionId, project.id('Hero')) as { json: string },
    );
    const candidates = JSON.parse(stored.json) as { candidates: object[] };
    candidates.candidates.push({ strategy: 'native' });
    update(
      "UPDATE raw_props SET representation_candidates_json = ? WHERE session_id = ? AND component_id = ? AND name = 'cta'",
      JSON.stringify(candidates),
    );
    expect(derived('Hero')).toEqual({
      plans: new Map(),
      warnings: ["model for 'cta' not used: Stored candidates offer native beside a model; re-run extraction"],
    });
  });

  it('holds a named model when the captured source is unavailable', () => {
    name('Hero', 'cta');
    expect(derived('Hero', { unavailable: 'source is gone' })).toEqual({
      plans: new Map(),
      warnings: ["model for 'cta' not used: captured source unavailable (source is gone)"],
    });
  });

  it('holds a named model whose plan is not valid', () => {
    name('Action', 'action');
    const models = derived('Action');
    expect(models.plans.size).toBe(0);
    expect(models.warnings).toEqual([expect.stringContaining("model for 'action' not used: /source/")]);
    expect(models.warnings[0]).toContain('Source kind has no proven editable field representation');
  });

  it('holds a named model whose saved selection no longer matches its input', () => {
    name('Hero', 'cta');
    update(
      "UPDATE model_selections SET candidate_id = ? WHERE session_id = ? AND component_id = ? AND prop_name = 'cta'",
      'old',
    );
    expect(derived('Hero')).toEqual({
      plans: new Map(),
      warnings: [
        "model for 'cta' not used: Saved model selection names a candidate this input no longer offers; regenerate or reject this component",
      ],
    });
  });
});
