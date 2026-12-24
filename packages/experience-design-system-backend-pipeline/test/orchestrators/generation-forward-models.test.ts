import type { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import {
  deriveModelPlan,
  saveModelSelection,
} from '../../src/persistence/src/session/repositories/model-selections.js';
import { openCapturedSource } from '../../src/persistence/src/session/repositories/source-evidence-store/reader.js';
import { boundGraphFiles } from '../../src/persistence/src/session/repositories/source-type-graphs.js';
import { runGenerateComponentsSession } from '../../src/orchestrators/run-generate-components-session/run-generate-components-session.js';
import type { GenerateComponentsProgress } from '../../src/orchestrators/run-generate-components-session/types.js';
import type { InvokeAgentOptions } from '../../src/agents/types/invoker.js';
import { createModelProject, type ModelProject } from '../steps/models/model-project.js';

const agent = vi.hoisted(() => ({
  purposes: [] as string[],
  prompts: [] as string[],
  reply: (() => []) as (component: string) => object[],
}));

vi.mock('../../src/agents/invoker/create-local-cli-agent-invoker.js', () => ({
  createLocalCliAgentInvoker: () => ({
    invoke: async (options: InvokeAgentOptions) => {
      agent.purposes.push(options.purpose!);
      agent.prompts.push(options.prompt);
      const component = /^\w+ (\w+)/.exec(options.purpose!)![1]!;
      return {
        exitCode: 0,
        stdout: agent
          .reply(component)
          .map((call) => JSON.stringify(call))
          .join('\n'),
        stderr: '',
        timedOut: false,
        conversation: { agent: 'claude' as const, id: '00000000-0000-4000-8000-000000000003' },
      };
    },
    checkAuth: async () => 'ok' as const,
  }),
}));

let project: ModelProject;
let candidates: Map<string, string>;
let events: GenerateComponentsProgress[];
const savedDbPath = process.env.EDS_PIPELINE_DB_PATH;

const NAMES: Record<string, readonly string[]> = {
  'Hero.cta': ['HeroCta', 'HeroCtaLink'],
  'Banner.cta': ['BannerCta', 'BannerCtaLink'],
  'Card.promo': ['CardPromo', 'CardPromoLink'],
  'Teaser.cta': ['TeaserCta', 'TeaserCtaLink'],
  'Notice.cta': ['NoticeCta', 'NoticeCtaLink'],
};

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

function nameModels(...inputs: string[]): void {
  withDb((db, files) => {
    for (const input of inputs) {
      const [name, prop] = input.split('.') as [string, string];
      const { candidateId, plan } = deriveModelPlan(db, project.sessionId, files, project.id(name), prop);
      candidates.set(input, candidateId);
      saveModelSelection(db, project.sessionId, files, project.id(name), prop, {
        candidateId,
        renames: Object.fromEntries(plan.models.map((model, index) => [model.originalKey, NAMES[input]![index]!])),
      });
    }
  });
}

function forward(parent: string, child: string): void {
  const [parentName, parentProp] = parent.split('.') as [string, string];
  const [childName, childProp] = child.split('.') as [string, string];
  withDb((db) =>
    db
      .prepare(
        `INSERT INTO prop_forwards (session_id, parent_id, parent_prop, child_id, child_prop, strength)
         VALUES (?, ?, ?, ?, ?, 'inferred')`,
      )
      .run(project.sessionId, project.id(parentName), parentProp, project.id(childName), childProp),
  );
}

const classify = (component: string, ...props: string[]) => [
  {
    tool: 'classify_component',
    description: `${component}.`,
    rationale: { description: 'A section.', props: 'Kept every prop.', slots: 'No slots.' },
  },
  ...props.map((prop) => {
    const candidateId = candidates.get(`${component}.${prop}`);
    const decision = candidateId
      ? { representation_selection: { strategy: 'component-model', candidateId } }
      : { cdf_type: 'string', ...(VALUES[`${component}.${prop}`] ? { values: VALUES[`${component}.${prop}`] } : {}) };
    return { tool: 'classify_prop', prop, cdf_category: 'content', ...decision, reason: 'Decided.' };
  }),
];

const VALUES: Record<string, string[]> = { 'Label.text': ['Buy', 'Read'] };

const PROPS: Record<string, string[]> = {
  Hero: ['title', 'cta'],
  Banner: ['cta'],
  Card: ['promo', 'author'],
  Teaser: ['cta'],
  Notice: ['cta'],
  Label: ['text'],
};

async function generate(names: string[]) {
  withDb((db) =>
    session.applyScopeDecisions(db, project.sessionId, {
      accepted: names.map((name) => project.id(name)),
      rejected: [],
    }),
  );
  agent.reply = (component) => classify(component, ...PROPS[component]!);
  const result = await runGenerateComponentsSession({
    sessionId: project.sessionId,
    acceptedIds: names.map((name) => project.id(name)),
    agent: 'claude',
    promptOverrides: [],
    onProgress: (event) => events.push(event),
  });
  expect(result.allOk).toBe(true);
  return result;
}

const warnings = () =>
  withDb((db) =>
    db.prepare("SELECT component_id, reason FROM component_signals WHERE category = 'forward' ORDER BY reason").all(),
  ) as Array<{ component_id: string; reason: string }>;
const reruns = () => events.filter((event) => event.kind === 'component:forward-mismatch' && event.state === 'rerun');
const rechecks = () => agent.purposes.filter((purpose) => !purpose.startsWith('generate '));

afterAll(() => {
  if (savedDbPath === undefined) delete process.env.EDS_PIPELINE_DB_PATH;
  else process.env.EDS_PIPELINE_DB_PATH = savedDbPath;
});

describe('forwarded props attached to models', () => {
  beforeEach(async () => {
    project = await createModelProject('forward-models-', {
      Teaser: ['  cta?: Cta;'],
      Notice: ['  cta: Cta | null;'],
      Label: ['  text: string;'],
    });
    process.env.EDS_PIPELINE_DB_PATH = project.dbPath;
    candidates = new Map();
    events = [];
    agent.purposes.length = 0;
    agent.prompts.length = 0;
  }, 60000);
  afterEach(() => project.remove());

  it('agrees when both props are models of the same source type', async () => {
    nameModels('Hero.cta', 'Banner.cta');
    forward('Hero.cta', 'Banner.cta');
    await generate(['Hero', 'Banner']);
    expect(agent.purposes.sort()).toEqual(['generate Banner', 'generate Hero']);
    expect(warnings()).toEqual([]);
  });

  it('warns without a rerun when the two props are different models', async () => {
    nameModels('Hero.cta', 'Card.promo');
    forward('Hero.cta', 'Card.promo');
    await generate(['Hero', 'Card']);
    expect(rechecks()).toEqual([]);
    expect(reruns()).toEqual([]);
    expect(warnings()).toEqual([
      { component_id: project.id('Hero'), reason: 'Hero.cta → Card.promo: model HeroCta vs model CardPromo' },
    ]);
  });

  it('warns without a rerun when only the parent prop is a model', async () => {
    nameModels('Hero.cta');
    forward('Hero.cta', 'Banner.cta');
    await generate(['Hero', 'Banner']);
    expect(agent.purposes.sort()).toEqual(['generate Banner', 'generate Hero']);
    expect(warnings()).toEqual([
      { component_id: project.id('Hero'), reason: 'Hero.cta → Banner.cta: model HeroCta vs string' },
    ]);
  });

  it('warns on a native parent of a model child and never reruns the model', async () => {
    nameModels('Hero.cta');
    forward('Banner.cta', 'Hero.cta');
    await generate(['Hero', 'Banner']);
    expect(agent.purposes.sort()).toEqual(['generate Banner', 'generate Hero']);
    expect(agent.purposes.some((purpose) => purpose.includes('HeroCta'))).toBe(false);
    expect(warnings()).toEqual([
      { component_id: project.id('Banner'), reason: 'Banner.cta → Hero.cta: string vs model HeroCta' },
    ]);
  });

  it('agrees when an optional or nullable parent prop forwards to a required child prop of the same type', async () => {
    nameModels('Teaser.cta', 'Notice.cta', 'Banner.cta');
    forward('Teaser.cta', 'Banner.cta');
    forward('Notice.cta', 'Banner.cta');
    await generate(['Teaser', 'Notice', 'Banner']);
    expect(agent.purposes.sort()).toEqual(['generate Banner', 'generate Notice', 'generate Teaser']);
    expect(warnings()).toEqual([]);
  });

  it('reruns a parent only for its native mismatch and keeps both warnings', async () => {
    nameModels('Hero.cta', 'Card.promo');
    forward('Hero.cta', 'Card.promo');
    forward('Hero.title', 'Label.text');
    await generate(['Hero', 'Card', 'Label']);
    expect(rechecks()).toEqual(['recheck Hero']);
    const recheck = agent.prompts[agent.purposes.indexOf('recheck Hero')]!;
    expect(recheck).toContain('- Hero.title → Label.text: string vs string [Buy, Read]');
    expect(recheck).not.toContain('Hero.cta');
    expect(warnings()).toEqual([
      { component_id: project.id('Hero'), reason: 'Hero.cta → Card.promo: model HeroCta vs model CardPromo' },
      { component_id: project.id('Hero'), reason: 'Hero.title → Label.text: string vs string [Buy, Read]' },
    ]);
  });
});
