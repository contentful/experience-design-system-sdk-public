import type { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildCDF } from '@contentful/experience-design-system-types';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import {
  deriveModelPlan,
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

function read(env: Record<string, string>, args: string[]): Record<string, unknown> {
  const saved = READ_ENV.map((name) => process.env[name]);
  for (const name of READ_ENV) process.env[name] = env[name] ?? '';
  try {
    return JSON.parse(readCommand(args).stdout) as Record<string, unknown>;
  } finally {
    READ_ENV.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
}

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

beforeAll(async () => {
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
}, 60000);
afterAll(() => {
  if (savedDbPath === undefined) delete process.env.EDS_PIPELINE_DB_PATH;
  else process.env.EDS_PIPELINE_DB_PATH = savedDbPath;
  project.remove();
});
afterEach(() => {
  agent.prompts.length = 0;
});

describe('generation with named models', () => {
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
    const heroModel = links.find((link) => link.parent_id === project.id('Hero'))!.child_id;
    expect(links.filter((link) => link.parent_id === heroModel)).toEqual([
      { parent_id: heroModel, slot_name: 'link', child_id: expect.stringMatching(/^Model_/) },
    ]);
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
