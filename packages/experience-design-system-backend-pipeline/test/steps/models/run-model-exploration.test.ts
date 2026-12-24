import type { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as session from '../../../src/persistence/src/session/repositories/db.js';
import { readCommand } from '../../../src/source-evidence/indexed-evidence/read-command.js';
import { openCapturedSource } from '../../../src/persistence/src/session/repositories/source-evidence-store/reader.js';
import {
  deriveModelPlan,
  loadTakenComponentNames,
} from '../../../src/persistence/src/session/repositories/model-selections.js';
import {
  acceptedModelWork,
  runModelExploration,
  type ModelExplorationRequest,
} from '../../../src/steps/models/src/services/run-model-exploration.js';
import type { InvokeAgentOptions } from '../../../src/agents/types/invoker.js';
import { exploreModels } from '../../../src/orchestrators/run-import-generation/helpers/explore-models.js';
import { createModelProject, type ModelProject } from './model-project.js';

let project: ModelProject;
let dbPath: string;
let sessionId: string;
const id = (name: string) => project.id(name);

beforeAll(async () => {
  project = await createModelProject('model-exploration-');
  ({ dbPath, sessionId } = project);
}, 60000);
afterAll(() => project.remove());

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

interface Assignment {
  id: string;
  key: string;
  inputs: string[];
}

type Reply = (assignment: Assignment, attempt: number) => string | null;

function readWork(env: Readonly<Record<string, string>> | undefined) {
  const [work, ...frames] = readAs(env, ['work'])
    .trim()
    .split('\n')
    .map((frame) => JSON.parse(frame) as { op: string; args: string[]; result: unknown });
  return {
    assignment: (work!.result as { assignment: Assignment }).assignment,
    frames,
    models: new Map(frames.map((frame) => [frame.args[1]!, frame.result as ModelRead])),
  };
}

function stubAgent(reply: Reply = () => null) {
  const prompts: string[] = [];
  const options: InvokeAgentOptions[] = [];
  const works: Array<ReturnType<typeof readWork>> = [];
  const invoker = {
    invoke: async (call: InvokeAgentOptions) => {
      prompts.push(call.prompt);
      options.push(call);
      const work = readWork(call.env);
      works.push(work);
      const { assignment } = work;
      const attempt = Number(call.env!.EDS_AGENT_CALL_ID!.split(':').at(-1));
      const custom = reply(assignment, attempt);
      const lines =
        custom ??
        assignment.inputs
          .flatMap((input) => {
            const read = work.models.get(input)!;
            return read.models.map((model, index) =>
              JSON.stringify({
                tool: 'name_model',
                input,
                modelKey: model.originalKey,
                name: `${assignment.key}${input[0]!.toUpperCase()}${input.slice(1)}${index || ''}`,
                description: `Data for ${input}.`,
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
  return { invoker, prompts, options, works };
}

async function explore(
  acceptedNames: string[],
  invoker: ModelExplorationRequest['invoker'],
  keep = false,
  agent: ModelExplorationRequest['agent'] = 'claude',
) {
  const db = session.openPipelineDb(dbPath);
  if (!keep) db.exec('DELETE FROM model_selections');
  const opened = openCapturedSource(db, sessionId);
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  const files = {
    fileById: (fileId: string) => opened.authority.fileById(fileId),
    bindLocation: opened.authority.bindLocation.bind(opened.authority),
  } as ModelExplorationRequest['files'];
  try {
    const result = await runModelExploration({
      db,
      dbPath,
      sessionId,
      work: acceptedModelWork(db, sessionId, acceptedNames.map(id)),
      files,
      invoker,
      agent,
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
      expect(new Set(agent.prompts).size).toBe(1);
      for (const name of ['Hero', 'Card', 'Media']) expect(agent.prompts[0]).not.toContain(id(name));
      expect(agent.prompts[0]).toContain('READ work: your assignment and the model read of each input to name');
      expect(agent.works.map((work) => work.assignment).sort((a, b) => a.key.localeCompare(b.key))).toEqual([
        { id: id('Card'), key: 'Card', inputs: ['author', 'promo'] },
        { id: id('Hero'), key: 'Hero', inputs: ['cta'] },
        { id: id('Media'), key: 'Media', inputs: ['media'] },
      ]);
    } finally {
      run.close();
    }
  });

  it('gives an explorer call its own inputs and model reads from work, and a generate call the generation bundle', async () => {
    const env = (callId?: string) => ({
      EDS_SESSION_ID: sessionId,
      EDS_PIPELINE_DB_PATH: dbPath,
      EDS_AGENT_CALL_ID: callId ?? '',
    });
    const db = session.openPipelineDb(dbPath);
    db.exec('DELETE FROM model_selections');
    db.close();
    const card = readWork(env(`model-component:${id('Card')}:1`));
    expect(card.assignment).toEqual({ id: id('Card'), key: 'Card', inputs: ['author', 'promo'] });
    expect(card.frames.map((frame) => [frame.op, frame.args])).toEqual([
      ['model', [id('Card'), 'author']],
      ['model', [id('Card'), 'promo']],
    ]);
    expect(card.frames[1]!.result).toEqual(JSON.parse(readAs(env(), ['model', id('Card'), 'promo'])));
    const generate = readAs(env(`components:${id('Card')}:1`), ['work'])
      .trim()
      .split('\n')
      .map((frame) => (JSON.parse(frame) as { op: string }).op);
    expect(generate).toEqual(['work', 'component', 'source']);
    expect(JSON.parse(readAs(env(), ['work']))).toEqual({ op: 'work', args: [], error: 'work needs a runner call' });

    const run = await explore(['Hero'], stubAgent().invoker);
    run.close();
    expect(readWork(env(`model-component:${id('Hero')}:1`))).toMatchObject({
      assignment: { id: id('Hero'), key: 'Hero', inputs: [] },
      frames: [],
    });
  });

  it('leaves an input whose model fails to derive out of work, and still names the others', async () => {
    const db = session.openPipelineDb(dbPath);
    const where = 'session_id = ? AND component_id = ? AND name = ?';
    const row = db
      .prepare(`SELECT source_root_id FROM raw_props WHERE ${where}`)
      .get(sessionId, id('Card'), 'promo') as {
      source_root_id: string;
    };
    db.prepare(`UPDATE raw_props SET source_root_id = NULL WHERE ${where}`).run(sessionId, id('Card'), 'promo');
    db.close();
    try {
      const agent = stubAgent();
      const run = await explore(['Card'], agent.invoker);
      try {
        expect(agent.works.map((work) => work.assignment.inputs)).toEqual([['author']]);
        expect(run.result).toMatchObject({ explored: 1, held: 1 });
        expect(rows(run.db).map((stored) => stored.prop_name)).toEqual(['author']);
      } finally {
        run.close();
      }
    } finally {
      const restore = session.openPipelineDb(dbPath);
      restore
        .prepare(`UPDATE raw_props SET source_root_id = ? WHERE ${where}`)
        .run(row.source_root_id, sessionId, id('Card'), 'promo');
      restore.close();
    }
  });

  describe('warm-up', () => {
    const timed = () => {
      const agent = stubAgent();
      const events: string[] = [];
      const invoke = agent.invoker.invoke;
      agent.invoker.invoke = async (call) => {
        const subject = call.env!.EDS_AGENT_CALL_ID!.split(':')[1];
        events.push(`start ${subject}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const result = await invoke(call);
        events.push(`end ${subject}`);
        return result;
      };
      return { invoker: agent.invoker, events };
    };

    it('on claude, finishes the first call before the others start', async () => {
      const { invoker, events } = timed();
      const run = await explore(['Hero', 'Card', 'Media'], invoker);
      run.close();
      expect(events[1]).toBe(events[0]!.replace('start', 'end'));
      expect(events.slice(2, 4).every((event) => event.startsWith('start '))).toBe(true);
    });

    it('on other runtimes, starts every call at once', async () => {
      const { invoker, events } = timed();
      const run = await explore(['Hero', 'Card', 'Media'], invoker, false, 'codex');
      run.close();
      expect(events.slice(0, 3).every((event) => event.startsWith('start '))).toBe(true);
    });
  });

  it('retries a rejected reply and then holds the inputs without failing the run', async () => {
    const agent = stubAgent((assignment, attempt) =>
      assignment.key === 'Hero' || attempt === 1 ? '{"tool":"name_model","input":"nope"}' : null,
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

  it('makes no agent call on a second run for inputs that are already saved', async () => {
    const first = await explore(['Hero', 'Card'], stubAgent().invoker);
    first.close();
    const agent = stubAgent();
    const second = await explore(['Hero', 'Card'], agent.invoker, true);
    try {
      expect(agent.prompts).toEqual([]);
      expect(second.result).toEqual({ explored: 0, held: 0, saved: 3, warnings: [], promptChars: [] });
    } finally {
      second.close();
    }
  });

  it('takes every session export key and every saved model name', async () => {
    const run = await explore(['Hero', 'Card'], stubAgent().invoker);
    try {
      expect([...loadTakenComponentNames(run.db, sessionId)].sort()).toEqual(
        [
          'Banner',
          'Card',
          'CardAuthor',
          'CardAuthor1',
          'CardPromo',
          'CardPromo1',
          'Hero',
          'HeroCta',
          'HeroCta1',
          'Media',
        ].sort(),
      );
    } finally {
      run.close();
    }
  });

  it('runs no agent when nothing accepted offers a model', async () => {
    const agent = stubAgent();
    const run = await explore([], agent.invoker);
    try {
      expect(run.result).toEqual({ explored: 0, held: 0, saved: 0, warnings: [], promptChars: [] });
      expect(agent.prompts).toEqual([]);
    } finally {
      run.close();
    }
  });

  it('holds only unsaved inputs when captured source is unavailable', async () => {
    const first = await explore(['Hero'], stubAgent().invoker);
    first.close();
    const db = session.openPipelineDb(dbPath);
    const step = db
      .prepare(
        "SELECT id, status FROM steps WHERE session_id = ? AND command = 'analyze extract' ORDER BY id DESC LIMIT 1",
      )
      .get(sessionId) as { id: number; status: string };
    db.prepare("UPDATE steps SET status = 'running' WHERE id = ?").run(step.id);
    db.close();
    const saved = process.env.EDS_PIPELINE_DB_PATH;
    process.env.EDS_PIPELINE_DB_PATH = dbPath;
    try {
      const result = await exploreModels(
        {
          sessionId,
          decisions: { accepted: ['Hero', 'Card'].map(id), rejected: [] },
          tokensPath: '',
          tokenSessionId: null,
          agent: 'claude',
          promptOverrides: [],
        },
        () => {},
      );
      expect(result).toMatchObject({ explored: 0, saved: 1, held: 2 });
      expect(result.warnings).toEqual([expect.stringContaining('captured source unavailable')]);
    } finally {
      if (saved === undefined) delete process.env.EDS_PIPELINE_DB_PATH;
      else process.env.EDS_PIPELINE_DB_PATH = saved;
      const restore = session.openPipelineDb(dbPath);
      restore.prepare('UPDATE steps SET status = ? WHERE id = ?').run(step.status, step.id);
      restore.close();
    }
  });
});

describe('work for a component with more inputs than one command holds', () => {
  let grid: ModelProject;
  beforeAll(async () => {
    grid = await createModelProject('model-work-cap-', {
      Grid: Array.from({ length: 9 }, (_, index) => `  p${index}: { href: string; tracking: { campaign: string } };`),
    });
  }, 60000);
  afterAll(() => grid.remove());

  it('lists every input and runs seven model reads, so one more read still fits', () => {
    const env = {
      EDS_SESSION_ID: grid.sessionId,
      EDS_PIPELINE_DB_PATH: grid.dbPath,
      EDS_AGENT_CALL_ID: `model-component:${grid.id('Grid')}:1`,
    };
    const work = readWork(env);
    expect(work.assignment.inputs).toHaveLength(9);
    expect(work.frames).toHaveLength(7);
    const joined = readAs(env, ['work', '+', 'component', grid.id('Grid')])
      .trim()
      .split('\n');
    expect(joined.map((frame) => (JSON.parse(frame) as { op: string }).op)).toEqual([
      'work',
      ...Array.from({ length: 7 }, () => 'model'),
      'component',
    ]);
  });
});
