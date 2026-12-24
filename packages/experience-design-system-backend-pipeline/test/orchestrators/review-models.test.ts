import type { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCDF, type CDFComponentEntry } from '@contentful/experience-design-system-types';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import {
  deriveModelPlan,
  saveModelSelection,
} from '../../src/persistence/src/session/repositories/model-selections.js';
import { openCapturedSource } from '../../src/persistence/src/session/repositories/source-evidence-store/reader.js';
import { boundGraphFiles } from '../../src/persistence/src/session/repositories/source-type-graphs.js';
import { readCommand } from '../../src/source-evidence/indexed-evidence/read-command.js';
import { runGenerateComponentsSession } from '../../src/orchestrators/run-generate-components-session/run-generate-components-session.js';
import {
  finalizeReviewSession,
  loadGeneratedReviewFamily,
  loadReviewSessionState,
  refreshGeneratedReviewWarnings,
  saveGeneratedReviewComponent,
  saveGeneratedReviewDraft,
} from '../../src/orchestrators/review-generated-session/review-generated-session.js';
import type { GeneratedReviewEntry } from '../../src/orchestrators/review-generated-session/types.js';
import type { InvokeAgentOptions } from '../../src/agents/types/invoker.js';
import { createModelProject, type ModelProject } from '../steps/models/model-project.js';

vi.mock('../../src/agents/invoker/create-local-cli-agent-invoker.js', () => ({
  createLocalCliAgentInvoker: () => ({
    invoke: async (options: InvokeAgentOptions) => {
      const name = /^generate (\w+)/.exec(options.purpose ?? '')![1]!;
      const env = (options.env ?? {}) as Record<string, string>;
      return { exitCode: 0, stdout: reply(name, env).join('\n'), stderr: '', timedOut: false };
    },
    checkAuth: async () => 'ok' as const,
  }),
}));

let project: ModelProject;
const savedDbPath = process.env.EDS_PIPELINE_DB_PATH;

function readModel(env: Record<string, string>, name: string, prop: string): { candidateId: string } {
  const saved = { id: process.env.EDS_SESSION_ID, call: process.env.EDS_AGENT_CALL_ID };
  process.env.EDS_SESSION_ID = env.EDS_SESSION_ID ?? '';
  process.env.EDS_AGENT_CALL_ID = env.EDS_AGENT_CALL_ID ?? '';
  try {
    return JSON.parse(readCommand(['model', project.id(name), prop]).stdout) as { candidateId: string };
  } finally {
    if (saved.id === undefined) delete process.env.EDS_SESSION_ID;
    else process.env.EDS_SESSION_ID = saved.id;
    if (saved.call === undefined) delete process.env.EDS_AGENT_CALL_ID;
    else process.env.EDS_AGENT_CALL_ID = saved.call;
  }
}

const agent: { category: string; cta?: object } = { category: 'content' };

function readOp(env: Record<string, string>, op: string, id: string): unknown {
  const saved = process.env.EDS_SESSION_ID;
  process.env.EDS_SESSION_ID = env.EDS_SESSION_ID ?? '';
  try {
    return JSON.parse(readCommand([op, id]).stdout) as unknown;
  } finally {
    if (saved === undefined) delete process.env.EDS_SESSION_ID;
    else process.env.EDS_SESSION_ID = saved;
  }
}

function reply(name: string, env: Record<string, string>): string[] {
  const select = (prop: string) => ({
    tool: 'classify_prop',
    prop,
    cdf_category: agent.category,
    representation_selection: { strategy: 'component-model', candidateId: readModel(env, name, prop).candidateId },
    description: `The ${prop}.`,
    reason: 'The model read is selected.',
  });
  const calls: object[] = [
    {
      tool: 'classify_component',
      description: `${name}.`,
      rationale: { description: 'A section.', props: 'Kept every prop.', slots: 'No slots.' },
    },
    agent.cta ? { tool: 'classify_prop', prop: 'cta', ...agent.cta } : select('cta'),
  ];
  if (name === 'Hero')
    calls.push({
      tool: 'classify_prop',
      prop: 'title',
      cdf_type: 'string',
      cdf_category: 'content',
      required: true,
      description: 'The title.',
      reason: 'Plain text.',
    });
  return calls.map((call) => JSON.stringify(call));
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

const query = (sql: string, ...args: string[]) => withDb((db) => db.prepare(sql).all(project.sessionId, ...args));
const document = () => withDb((db) => buildCDF(session.loadCDFComponents(db, project.sessionId), []))!;
const rows = () => loadReviewSessionState({ extractSessionId: project.sessionId }).entries;
const row = (key: string) => rows().find((entry) => entry.key === key)!;
const fieldEditorDraft = (current: GeneratedReviewEntry, entry: CDFComponentEntry, key = current.key) => {
  const { $model: _binding, ...rest } = entry;
  return JSON.stringify({ [key]: rest });
};
const save = (current: GeneratedReviewEntry, entry: CDFComponentEntry, key?: string) =>
  saveGeneratedReviewDraft(project.sessionId, current, fieldEditorDraft(current, entry, key));

const generate = (names: string[]) =>
  runGenerateComponentsSession({
    sessionId: project.sessionId,
    acceptedIds: names.map((name) => project.id(name)),
    agent: 'claude',
    promptOverrides: [],
  });

beforeEach(async () => {
  agent.category = 'content';
  delete agent.cta;
  project = await createModelProject('review-models-');
  process.env.EDS_PIPELINE_DB_PATH = project.dbPath;
  withDb((db, files) => {
    for (const name of ['Hero', 'Banner']) {
      const { candidateId, plan } = deriveModelPlan(db, project.sessionId, files, project.id(name), 'cta');
      saveModelSelection(db, project.sessionId, files, project.id(name), 'cta', {
        candidateId,
        renames: Object.fromEntries(
          plan.models.map((model, index) => [model.originalKey, `${name}${index ? 'CtaLink' : 'Cta'}`]),
        ),
      });
    }
    session.applyScopeDecisions(db, project.sessionId, {
      accepted: [project.id('Hero'), project.id('Banner')],
      rejected: [project.id('Card'), project.id('Media')],
    });
  });
}, 60000);

afterEach(() => project.remove());

afterAll(() => {
  if (savedDbPath === undefined) delete process.env.EDS_PIPELINE_DB_PATH;
  else process.env.EDS_PIPELINE_DB_PATH = savedDbPath;
});

describe('review of generated models', () => {
  beforeEach(async () => {
    expect((await generate(['Hero', 'Banner'])).allOk).toBe(true);
  }, 60000);

  it('lists each model after its owner, with its fields and the owner slot that holds it', () => {
    const entries = rows();
    expect(entries.map((entry) => entry.key)).toEqual([
      'Banner',
      'BannerCta',
      'BannerCtaLink',
      'Hero',
      'HeroCta',
      'HeroCtaLink',
    ]);
    const hero = row('Hero');
    expect(hero.entry).not.toHaveProperty('$representationPlans');
    expect(hero.entry.$slots?.cta).toMatchObject({ $allowedComponents: ['HeroCta'], $description: 'The cta.' });
    expect(hero.generationError).toBeUndefined();
    const model = row('HeroCta');
    expect(model.componentId).toMatch(/^Model_/);
    expect(model.entry.$model?.componentId).toBe(project.id('Hero'));
    expect(model.entry.$properties).toHaveProperty('label');
    expect(model.entry.$slots?.link).toMatchObject({ $allowedComponents: ['HeroCtaLink'] });
    expect(model.generationError).toBeUndefined();
  });

  it('saves a renamed model and an edited field description, and the reloaded document shows both', () => {
    const model = row('HeroCtaLink');
    const field = Object.keys(model.entry.$properties)[0]!;
    const edited = structuredClone(model.entry);
    edited.$properties[field]!.$description = 'Where the action leads.';
    save(model, edited, 'HeroActionLink');
    const doc = document() as Record<string, CDFComponentEntry>;
    expect(doc.HeroActionLink!.$properties[field]!.$description).toBe('Where the action leads.');
    expect(doc.HeroCta!.$slots!.link!.$allowedComponents).toEqual(['HeroActionLink']);
    expect(doc).not.toHaveProperty('HeroCtaLink');
    expect(row('HeroActionLink').componentId).toBe(model.componentId);
    expect(
      query(
        "SELECT decided_by FROM component_links WHERE session_id = ? AND kind = 'model' AND parent_id = ?",
        project.id('Hero'),
      ),
    ).toEqual([{ decided_by: 'generate' }]);
    const env = { EDS_SESSION_ID: project.sessionId };
    const linked = (op: string) =>
      JSON.stringify((readOp(env, op, project.id('Hero')) as { links?: unknown }).links ?? []);
    expect(linked('findings')).toContain(row('HeroCta').componentId);
    expect(linked('component')).not.toContain('Model_');
    expect(loadGeneratedReviewFamily(project.sessionId, project.id('Hero')).map((entry) => entry.key)).toEqual([
      'Hero',
      'HeroCta',
      'HeroActionLink',
    ]);
  });

  it('refuses a model edit that changes its source fields or takes a used name', () => {
    const model = row('HeroCta');
    const added = structuredClone(model.entry);
    added.$properties.extra = { $type: 'string', $category: 'content' };
    expect(() => save(model, added)).toThrow('A model keeps the fields and slots of its source type');
    expect(() => save(model, model.entry, 'Banner')).toThrow("Component name 'Banner' is already taken");
  });

  it('keeps a slot description edited on the owner after a save and a reload', () => {
    const hero = row('Hero');
    const edited = structuredClone(hero.entry);
    edited.$slots!.cta!.$description = 'The main action.';
    save(hero, edited);
    expect((document() as Record<string, CDFComponentEntry>).Hero!.$slots!.cta!.$description).toBe('The main action.');
    expect(query('SELECT name FROM raw_slots WHERE session_id = ? AND component_id = ?', project.id('Hero'))).toEqual(
      [],
    );
    expect(row('Hero').entry.$slots?.cta?.$description).toBe('The main action.');
  });

  it('unlinks a model slot removed on the owner and leaves no model rows behind', () => {
    const hero = row('Hero');
    const { $slots: _slots, ...edited } = hero.entry;
    save(hero, edited);
    expect(
      query(
        "SELECT child_id FROM component_links WHERE session_id = ? AND kind = 'model' AND parent_id = ?",
        project.id('Hero'),
      ),
    ).toEqual([]);
    expect(
      query("SELECT component_id FROM components WHERE session_id = ? AND component_id LIKE 'Model_%'"),
    ).toHaveLength(1);
    expect(withDb((db) => session.backfillUnclassifiedProps(db, project.sessionId))).toBe(0);
    const doc = document() as Record<string, CDFComponentEntry>;
    expect(doc).not.toHaveProperty('HeroCta');
    expect(doc.Hero!.$slots).toBeUndefined();
    expect(doc.Hero!.$properties.cta).toMatchObject({ $category: 'unattached' });
    expect(doc.BannerCta).toBeDefined();
    expect(rows().map((entry) => entry.key)).toEqual(['Banner', 'BannerCta', 'BannerCtaLink', 'Hero']);
  });

  it('keeps same-shaped models of two owners separate', () => {
    const hero = row('HeroCta');
    const banner = row('BannerCta');
    expect(hero.componentId).not.toBe(banner.componentId);
    expect(hero.entry.$properties).toEqual(banner.entry.$properties);
    const edited = structuredClone(banner.entry);
    edited.$description = 'A banner action.';
    save(banner, edited);
    const doc = document() as Record<string, CDFComponentEntry>;
    expect(doc.BannerCta!.$description).toBe('A banner action.');
    expect(doc.HeroCta!.$description).not.toBe('A banner action.');
  });

  it('counts and writes only the owners when review is finalized', () => {
    const counts = finalizeReviewSession(
      project.sessionId,
      rows().map((entry) => ({ ...entry, status: entry.key.startsWith('Banner') ? 'rejected' : 'accepted' })),
    );
    expect(counts).toEqual({ accepted: 1, rejected: 1, unresolved: 0 });
    expect(Object.keys(document())).toEqual(expect.arrayContaining(['Hero', 'HeroCta', 'HeroCtaLink']));
    expect(document()).not.toHaveProperty('BannerCta');
  });

  it('keeps a default edited on a design field of a model', () => {
    const model = row('HeroCta');
    const edited = structuredClone(model.entry);
    edited.$properties.label = { ...edited.$properties.label!, $category: 'design', $default: 'Go' };
    save(model, edited);
    expect((document() as Record<string, CDFComponentEntry>).HeroCta!.$properties.label).toMatchObject({
      $category: 'design',
      $default: 'Go',
    });
  });

  it('refuses value and token list edits on a model field instead of dropping them', () => {
    const model = row('HeroCta');
    const values = structuredClone(model.entry);
    values.$properties.label = { ...values.$properties.label!, $values: ['Buy', 'Sell'] };
    expect(() => save(model, values)).toThrow("Model field 'label' keeps its source $values");
    const tokens = structuredClone(model.entry);
    tokens.$properties.label = { ...tokens.$properties.label!, '$token.allowed': ['color.primary'] };
    expect(() => saveGeneratedReviewComponent(project.sessionId, model, tokens)).toThrow(
      "Model field 'label' keeps its source $token.allowed",
    );
  });

  it('clears a model description and a model slot description that the field editor leaves out', () => {
    const model = row('HeroCta');
    const described = structuredClone(model.entry);
    described.$description = 'The main action.';
    described.$slots!.link!.$description = 'Where it goes.';
    save(model, described);
    expect(row('HeroCta').entry).toMatchObject({ $description: 'The main action.' });
    const cleared = structuredClone(row('HeroCta').entry);
    delete cleared.$description;
    delete cleared.$slots!.link!.$description;
    save(row('HeroCta'), cleared);
    const doc = document() as Record<string, CDFComponentEntry>;
    expect(doc.HeroCta).not.toHaveProperty('$description');
    expect(doc.HeroCta!.$slots!.link).not.toHaveProperty('$description');
    const [stored] = query(
      'SELECT edits_json FROM model_selections WHERE session_id = ? AND component_id = ?',
      project.id('Hero'),
    ) as Array<{ edits_json: string }>;
    const edit = (JSON.parse(stored!.edits_json) as Record<string, CDFComponentEntry>)[row('HeroCta').componentId]!;
    expect(edit.$description).toBe('');
    expect(edit.$slots!.link!.$description).toBe('');
  });

  it('keeps a property that replaces a removed model slot', () => {
    const hero = row('Hero');
    const { $slots: _slots, ...edited } = structuredClone(hero.entry);
    edited.$properties.cta = { $type: 'string', $category: 'content', $description: 'A plain action label.' };
    save(hero, edited);
    const doc = document() as Record<string, CDFComponentEntry>;
    expect(doc.Hero!.$properties.cta).toEqual({
      $type: 'string',
      $category: 'content',
      $description: 'A plain action label.',
    });
    expect(doc).not.toHaveProperty('HeroCta');
  });

  it('keeps the model of a held owner through finalize', async () => {
    agent.category = 'design';
    const held = await generate(['Hero']);
    expect(held.results[0]).toMatchObject({ failed: true, reviewRequired: true });
    expect(rows().map((entry) => entry.key)).toEqual(expect.arrayContaining(['Hero', 'HeroCta', 'HeroCtaLink']));
    expect(row('Hero').generationError).toBeUndefined();
    finalizeReviewSession(
      project.sessionId,
      rows().map((entry) => ({ ...entry, status: 'accepted' })),
    );
    const doc = document() as Record<string, CDFComponentEntry>;
    expect(doc.Hero!.$slots!.cta).toMatchObject({ $allowedComponents: ['HeroCta'] });
    expect(doc.Hero!.$properties).not.toHaveProperty('cta');
    expect(doc.HeroCta).toBeDefined();
    expect(query('SELECT name FROM raw_slots WHERE session_id = ? AND component_id = ?', project.id('Hero'))).toEqual(
      [],
    );
  });

  it('drops only a rejected model at finalize and keeps its owner with the prop unattached', async () => {
    finalizeReviewSession(
      project.sessionId,
      rows().map((entry) => ({ ...entry, status: entry.key === 'HeroCtaLink' ? 'rejected' : 'accepted' })),
    );
    const doc = document() as Record<string, CDFComponentEntry>;
    expect(doc.Hero!.$properties.cta).toMatchObject({ $category: 'unattached' });
    expect(doc.Hero!.$slots).toBeUndefined();
    expect(doc).not.toHaveProperty('HeroCta');
    expect(doc).not.toHaveProperty('HeroCtaLink');
    expect(doc.BannerCta).toBeDefined();
    expect(
      query(
        "SELECT child_id FROM component_links WHERE session_id = ? AND kind = 'model' AND parent_id = ?",
        project.id('Hero'),
      ),
    ).toEqual([]);
    expect(rows().map((entry) => entry.key)).toEqual(['Banner', 'BannerCta', 'BannerCtaLink', 'Hero']);
    expect((await generate(['Hero'])).allOk).toBe(true);
    expect(document()).toHaveProperty('HeroCta');
  });

  it('refuses a changed requiredness or allowed list on a model slot', () => {
    const model = row('HeroCta');
    const optional = structuredClone(model.entry);
    optional.$slots!.link!.$required = false;
    expect(() => save(model, optional)).toThrow("Model slot 'link' keeps its source $required");
    const other = structuredClone(model.entry);
    other.$slots!.link!.$allowedComponents = ['BannerCtaLink'];
    expect(() => save(model, other)).toThrow("Model slot 'link' keeps its source $allowedComponents");
  });

  it('keeps an empty default when the field editor leaves it out of a description-only save', () => {
    const model = row('HeroCta');
    const empty = structuredClone(model.entry);
    empty.$properties.label = { ...empty.$properties.label!, $category: 'design', $default: '' };
    save(model, empty);
    const described = structuredClone(row('HeroCta').entry);
    delete described.$properties.label!.$default;
    described.$properties.label!.$description = 'The button text.';
    save(row('HeroCta'), described);
    expect(row('HeroCta').entry.$properties.label).toMatchObject({ $default: '', $description: 'The button text.' });
  });

  it('refuses a changed requiredness or allowed list on the owner model slot and keeps the stored slot', () => {
    const hero = row('Hero');
    const optional = structuredClone(hero.entry);
    optional.$slots!.cta!.$required = !hero.entry.$slots!.cta!.$required;
    expect(() => save(hero, optional)).toThrow(
      "Model slot 'cta' keeps its source $required; only its description can change",
    );
    const other = structuredClone(hero.entry);
    other.$slots!.cta!.$allowedComponents = ['Banner'];
    expect(() => save(hero, other)).toThrow("Model slot 'cta' keeps its source $allowedComponents");
    expect(row('Hero').entry).toEqual(hero.entry);
  });

  it('refuses an owner draft that keeps a model slot and adds a property of the same name', () => {
    const hero = row('Hero');
    const both = structuredClone(hero.entry);
    both.$properties.cta = { $type: 'string', $category: 'content' };
    expect(() => save(hero, both)).toThrow("'cta' is both a model slot and a property");
  });
});

describe('an owner held on its first generation', () => {
  beforeEach(async () => {
    agent.category = 'design';
    const held = await generate(['Hero']);
    expect(held.results[0]).toMatchObject({ failed: true, reviewRequired: true });
  }, 60000);

  it('lists the selected model under the held owner', () => {
    expect(rows().map((entry) => entry.key)).toEqual(['Banner', 'Hero', 'HeroCta', 'HeroCtaLink']);
    expect(row('Hero').entry.$slots?.cta).toMatchObject({ $allowedComponents: ['HeroCta'] });
    expect(row('Hero').entry.$properties).not.toHaveProperty('cta');
    expect(row('Hero').generationError).toBeUndefined();
  });

  it('keeps the model through owner edits saved on the held owner', () => {
    save(row('Hero'), { ...row('Hero').entry, $description: 'An edited hero.' });
    save(row('Hero'), { ...row('Hero').entry, $description: 'An edited hero again.' });
    expect(rows().map((entry) => entry.key)).toEqual(['Banner', 'Hero', 'HeroCta', 'HeroCtaLink']);
    expect(row('Hero').generationError).toBeUndefined();
    finalizeReviewSession(
      project.sessionId,
      rows().map((entry) => ({ ...entry, status: 'accepted' })),
    );
    const doc = document() as Record<string, CDFComponentEntry>;
    expect(doc.Hero).toMatchObject({ $description: 'An edited hero again.' });
    expect(doc.Hero!.$slots!.cta).toMatchObject({ $allowedComponents: ['HeroCta'] });
    expect(doc.HeroCta).toBeDefined();
  });

  const unbound = (value: unknown): unknown =>
    JSON.parse(JSON.stringify(value), (key, inner: unknown) =>
      key === '$model' || key === '$modelBinding' ? undefined : inner,
    );
  const reviewedDocument = () =>
    unbound(Object.fromEntries(rows().map(({ key, entry }) => [key, entry]))) as Record<string, CDFComponentEntry>;
  const acceptAll = () =>
    finalizeReviewSession(
      project.sessionId,
      rows().map((entry) => ({ ...entry, status: 'accepted' })),
    );

  it('shows a model renamed in review the way finalize exports it', () => {
    save(row('HeroCta'), row('HeroCta').entry, 'HeroButton');
    const reviewed = reviewedDocument();
    expect(reviewed.Hero!.$slots!.cta).toMatchObject({ $allowedComponents: ['HeroButton'] });
    expect(row('Hero').generationError).toBeUndefined();
    acceptAll();
    const doc = document() as Record<string, CDFComponentEntry>;
    expect(
      Object.keys(doc)
        .filter((key) => key.startsWith('Hero'))
        .sort(),
    ).toEqual(
      Object.keys(reviewed)
        .filter((key) => key.startsWith('Hero'))
        .sort(),
    );
    expect(unbound(doc.Hero!.$slots)).toEqual(reviewed.Hero!.$slots);
    expect(unbound(doc.HeroButton)).toEqual(reviewed.HeroButton);
  });

  it('shows a model field edited in review the way finalize exports it', () => {
    const model = row('HeroCta');
    const [field, definition] = Object.entries(model.entry.$properties)[0]!;
    save(model, {
      ...model.entry,
      $properties: { ...model.entry.$properties, [field]: { ...definition, $description: 'An edited field.' } },
    });
    const reviewed = reviewedDocument();
    expect(reviewed.HeroCta!.$properties[field]).toMatchObject({ $description: 'An edited field.' });
    acceptAll();
    expect(unbound((document() as Record<string, CDFComponentEntry>).HeroCta)).toEqual(reviewed.HeroCta);
  });

  it('returns the held owner family with a model edit, as review reloads it', () => {
    save(row('HeroCta'), row('HeroCta').entry, 'HeroButton');
    const family = loadGeneratedReviewFamily(project.sessionId, project.id('Hero'));
    expect(family.map((entry) => entry.key)).toEqual(['Hero', 'HeroButton', 'HeroCtaLink']);
    expect(family).toEqual(rows().filter((entry) => entry.key.startsWith('Hero')));
  });

  it('keeps a model slot description edited on the held owner', () => {
    const owner = row('Hero');
    save(owner, {
      ...owner.entry,
      $slots: { ...owner.entry.$slots, cta: { ...owner.entry.$slots!.cta!, $description: 'An edited action.' } },
    });
    expect(row('Hero').entry.$slots!.cta).toMatchObject({ $description: 'An edited action.' });
    expect(row('Hero').generationError).toBeUndefined();
    acceptAll();
    expect((document() as Record<string, CDFComponentEntry>).Hero!.$slots!.cta).toMatchObject({
      $description: 'An edited action.',
    });
  });

  it('refuses a changed requiredness or allowed list on the held owner model slot and keeps the draft', () => {
    const owner = row('Hero');
    const optional = structuredClone(owner.entry);
    optional.$slots!.cta!.$required = !owner.entry.$slots!.cta!.$required;
    expect(() => save(owner, optional)).toThrow(
      "Model slot 'cta' keeps its source $required; only its description can change",
    );
    const other = structuredClone(owner.entry);
    other.$slots!.cta!.$allowedComponents = ['Banner'];
    expect(() => save(owner, other)).toThrow("Model slot 'cta' keeps its source $allowedComponents");
    expect(row('Hero').entry).toEqual(owner.entry);
    expect(row('Hero').generationError).toBeUndefined();
  });

  it('exports the selected model once the hold is accepted', () => {
    finalizeReviewSession(
      project.sessionId,
      rows().map((entry) => ({ ...entry, status: 'accepted' })),
    );
    const doc = document() as Record<string, CDFComponentEntry>;
    expect(doc.Hero!.$slots!.cta).toMatchObject({ $allowedComponents: ['HeroCta'] });
    expect(doc.Hero!.$properties).not.toHaveProperty('cta');
    expect(doc.HeroCta).toBeDefined();
    expect(
      query(
        "SELECT slot_name FROM component_links WHERE session_id = ? AND kind = 'model' AND parent_id = ?",
        project.id('Hero'),
      ),
    ).toEqual([{ slot_name: 'cta' }]);
  });

  it('exports no model and keeps its link when the hold is rejected', () => {
    finalizeReviewSession(
      project.sessionId,
      rows().map((entry) => ({ ...entry, status: 'rejected' })),
    );
    expect(document() ?? {}).not.toHaveProperty('HeroCta');
    expect(
      query(
        "SELECT slot_name FROM component_links WHERE session_id = ? AND kind = 'model' AND parent_id = ?",
        project.id('Hero'),
      ),
    ).toEqual([{ slot_name: 'cta' }]);
  });
});

describe('a model selection the source no longer offers', () => {
  const staleError =
    "Model for 'cta' cannot be attached: Saved model selection names a candidate this input no longer offers";

  it.each([
    ['generated', 'content'],
    ['held', 'design'],
  ])(
    'loads review with the error on the %s owner only and keeps it for the finalize check',
    async (_kind, category) => {
      agent.category = category;
      await generate(['Hero', 'Banner']);
      withDb((db) =>
        db
          .prepare("UPDATE model_selections SET candidate_id = 'gone' WHERE session_id = ? AND component_id = ?")
          .run(project.sessionId, project.id('Hero')),
      );
      const entries = rows();
      expect(entries.map((entry) => entry.key)).toEqual(['Banner', 'BannerCta', 'BannerCtaLink', 'Hero']);
      const hero = entries.find((entry) => entry.key === 'Hero')!;
      expect(hero.generationError).toContain(staleError);
      expect(hero.entry).not.toHaveProperty('$representationPlans');
      expect(entries.filter((entry) => entry.key.startsWith('Banner')).map((entry) => entry.generationError)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      const accepted = refreshGeneratedReviewWarnings(
        project.sessionId,
        entries.map((entry) => ({ ...entry, status: 'accepted' as const })),
      );
      expect(accepted.find((entry) => entry.key === 'Hero')!.generationError).toContain(staleError);
      expect(accepted.filter((entry) => entry.generationError).map((entry) => entry.key)).toEqual(['Hero']);
      expect(() => save(hero, hero.entry)).toThrow(staleError);
      expect(rows().find((entry) => entry.key === 'Hero')!.generationError).toContain(staleError);
    },
  );

  it.each([
    ['generated', 'content'],
    ['held', 'design'],
  ])('holds a regenerated %s owner whose reply fails its checks and keeps the run going', async (_kind, category) => {
    agent.category = category;
    await generate(['Hero', 'Banner']);
    withDb((db) =>
      db
        .prepare("UPDATE model_selections SET candidate_id = 'gone' WHERE session_id = ? AND component_id = ?")
        .run(project.sessionId, project.id('Hero')),
    );
    agent.cta = { cdf_type: 'media', cdf_category: 'content', description: 'The cta.', reason: 'Plain.' };
    const run = await generate(['Hero']);
    expect(run.results[0]).toMatchObject({ failed: true, reviewRequired: true });
    const hero = row('Hero');
    expect(hero.generationError).toBeTruthy();
    expect(hero.entry).not.toHaveProperty('$representationPlans');
    expect(row('Banner').generationError).toBeUndefined();
  });
});
