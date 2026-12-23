// More than five tests: saved source facts can reach hundreds of MB, and this is the only test that keeps them out of the selection prompt the CLI builds.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  extractComponents,
  getOrCreateSession,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '@contentful/experience-design-system-backend-pipeline';

// The agent itself is scripted: it prints the tool calls a real agent would, and records the prompt it was given.
const agent = vi.hoisted(() => ({
  invocations: [] as Array<{ prompt: string; readCommand?: string; env?: Record<string, string> }>,
  result: { stdout: '', stderr: '', exitCode: 0, timedOut: false } as {
    stdout: string;
    stderr: string;
    exitCode: number;
    timedOut: boolean;
  },
}));

vi.mock('@contentful/experience-design-system-backend-pipeline', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@contentful/experience-design-system-backend-pipeline')>();
  return {
    ...actual,
    createLocalCliAgentInvoker: () => ({
      invoke: async (options: { prompt: string; readCommand?: string; env?: Record<string, string> }) => {
        agent.invocations.push({ prompt: options.prompt, readCommand: options.readCommand, env: options.env });
        return agent.result;
      },
    }),
  };
});

import { runSelection } from '../../../src/tui/import/steps/06-extraction/selection.js';

const component = (name: string) => ({
  name,
  source: `src/${name}.tsx`,
  framework: 'react' as const,
  props: [{ name: 'title', type: 'string', required: false, category: 'content' as const }],
  slots: [],
});

const lines = (...calls: Array<Record<string, unknown>>): string =>
  calls.map((call) => JSON.stringify(call)).join('\n');

describe('runSelection', () => {
  let dir: string;
  let previousDbPath: string | undefined;
  let sessionId: string;
  let ids: Record<string, string>;

  const seed = (names: string[]): void => {
    const db = openPipelineDb();
    try {
      sessionId = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
      storeRawComponents(db, sessionId, names.map(component));
      ids = Object.fromEntries(loadRawComponents(db, sessionId).map((row) => [row.name, row.component_id]));
    } finally {
      db.close();
    }
  };

  const decide = (tool: 'select_component' | 'reject_component', name: string, reason?: string) => ({
    tool,
    id: ids[name],
    name,
    ...(reason ? { reason } : {}),
  });

  const statuses = (): Record<string, { status: string; reason: string | null }> => {
    const db = openPipelineDb();
    try {
      const rows = db
        .prepare('SELECT name, status, reject_reason FROM raw_components WHERE session_id = ?')
        .all(sessionId) as Array<{ name: string; status: string; reject_reason: string | null }>;
      return Object.fromEntries(rows.map((row) => [row.name, { status: row.status, reason: row.reject_reason }]));
    } finally {
      db.close();
    }
  };

  const options = (overrides: Partial<Parameters<typeof runSelection>[0]> = {}) => ({
    sessionId,
    agent: 'claude' as const,
    ...overrides,
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'selection-'));
    previousDbPath = process.env.EDS_PIPELINE_DB_PATH;
    process.env.EDS_PIPELINE_DB_PATH = join(dir, 'pipeline.db');
    agent.invocations.length = 0;
    agent.result = { stdout: '', stderr: '', exitCode: 0, timedOut: false };
  });

  afterEach(async () => {
    if (previousDbPath === undefined) delete process.env.EDS_PIPELINE_DB_PATH;
    else process.env.EDS_PIPELINE_DB_PATH = previousDbPath;
    await rm(dir, { recursive: true, force: true });
  });

  it('records what the agent accepted and rejected, with the reason for a rejection', async () => {
    seed(['Card', 'Hero']);
    agent.result.stdout = lines(
      decide('select_component', 'Card'),
      decide('reject_component', 'Hero', 'internal layout helper'),
    );

    await runSelection(options());

    expect(statuses()).toEqual({
      Card: { status: 'accepted', reason: null },
      Hero: { status: 'rejected', reason: 'internal layout helper' },
    });
  });

  it('builds the same prompt whether or not the extracted components carry source facts', async () => {
    const path = join(dir, 'Card.tsx');
    await writeFile(path, 'export function Card({ title }: { title: string }) { return <h2>{title}</h2>; }');
    const [fresh] = (await extractComponents({ filePaths: [path], projectRoot: dir })).components;
    const { sourceClosure: _closure, sourceObservations: _observations, ...facts } = fresh!.componentFacts!;
    const extracted: typeof fresh = { ...fresh!, componentFacts: facts };
    const { componentFacts: _facts, sourceCandidates: _candidates, ...plain } = extracted!;
    const promptFor = async (saved: typeof extracted): Promise<string | undefined> => {
      const db = openPipelineDb();
      try {
        sessionId = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
        storeRawComponents(db, sessionId, [saved!]);
        expect(loadRawComponents(db, sessionId)[0]).not.toHaveProperty('componentFacts');
      } finally {
        db.close();
      }
      await runSelection(options());
      return agent.invocations.at(-1)?.prompt;
    };

    const withFacts = await promptFor(extracted);
    const withoutFacts = await promptFor(plain);

    expect(withFacts).toContain('Card');
    expect(withFacts).toBe(withoutFacts);
  });

  it('gives the agent component keys and the read tool, not the extracted definitions', async () => {
    seed(['Card']);

    await runSelection(options());

    const prompt = agent.invocations[0]?.prompt ?? '';
    expect(prompt).toContain(`{"id":"${ids.Card}","key":"Card","file":"src/Card.tsx"}`);
    expect(prompt).toMatch(/READ stands for: \S+ \S+read\.mjs\n/);
    expect(prompt).toContain('READ component COMPONENT_ID');
    expect(prompt).not.toMatch(/READ (remote|tokens|candidates|batch)/);
    expect(prompt).not.toContain('"props"');
  });

  it('grants only the read command and names the session and call for its log', async () => {
    seed(['Card']);

    await runSelection(options());

    const [call] = agent.invocations;
    expect(call?.readCommand).toMatch(/^\S+ \S+\/dist\/tools\/read\.mjs$/);
    expect(call?.prompt).toContain(`READ stands for: ${call?.readCommand}\n`);
    expect(call?.env).toMatchObject({
      EDS_SESSION_ID: sessionId,
      EDS_PIPELINE_DB_PATH: join(dir, 'pipeline.db'),
      EDS_AGENT_CALL_ID: 'select:selection:1',
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    });
  });

  it('applies each decision to the component with that id', async () => {
    const db = openPipelineDb();
    try {
      sessionId = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
      storeRawComponents(db, sessionId, [
        { ...component('Button'), source: 'src/forms/Button.tsx' },
        { ...component('Button'), source: 'src/nav/Button.tsx' },
      ]);
    } finally {
      db.close();
    }
    const read = () => {
      const handle = openPipelineDb();
      try {
        return handle
          .prepare('SELECT component_id, source, status FROM raw_components WHERE session_id = ? ORDER BY source')
          .all(sessionId) as Array<{ component_id: string; source: string; status: string }>;
      } finally {
        handle.close();
      }
    };
    const [forms, nav] = read();
    agent.result.stdout = lines(
      { tool: 'reject_component', id: forms!.component_id, name: 'Button', reason: 'source renders nothing' },
      { tool: 'select_component', id: nav!.component_id, name: 'Button' },
    );

    await runSelection(options());

    expect(read().map((row) => [row.source, row.status])).toEqual([
      ['src/forms/Button.tsx', 'rejected'],
      ['src/nav/Button.tsx', 'accepted'],
    ]);
  });

  it('skips and warns about a decision that carries no listed id', async () => {
    seed(['Card']);
    const before = statuses();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    agent.result.stdout = lines(
      { tool: 'reject_component', name: 'Card' },
      { tool: 'reject_component', id: 'x', name: 'Card' },
    );

    const stats = await runSelection(options());

    expect(statuses()).toEqual(before);
    const warning = 'skipped 2 decision(s) without a listed component id';
    expect(stats.warnings).toContain(warning);
    expect(stderr).toHaveBeenCalledWith(`Warning: selection agent: ${warning}\n`);
    stderr.mockRestore();
  });

  it('leaves a component alone when the agent says nothing about it', async () => {
    seed(['Card', 'Hero']);
    const before = statuses();
    agent.result.stdout = lines(decide('select_component', 'Card'));

    await runSelection(options());

    expect(statuses().Card?.status).toBe('accepted');
    expect(statuses().Hero).toEqual(before.Hero);
  });

  it('asks the agent again on every run', async () => {
    seed(['Card']);
    agent.result.stdout = lines(decide('select_component', 'Card'));
    await runSelection(options());
    agent.result.stdout = lines(decide('reject_component', 'Card', 'helper'));

    const stats = await runSelection(options());

    expect(agent.invocations).toHaveLength(2);
    expect(stats).toMatchObject({ components: 1, asked: 1 });
    expect(statuses()).toEqual({ Card: { status: 'rejected', reason: 'helper' } });
  });

  it('fails without touching the database when the agent times out', async () => {
    seed(['Card']);
    const before = statuses();
    agent.result = { stdout: '', stderr: '', exitCode: 0, timedOut: true };

    await expect(runSelection(options())).rejects.toThrow('selection agent timed out');

    expect(statuses()).toEqual(before);
  });

  it('writes nothing when the update fails part way through', async () => {
    seed(['Card', 'Hero']);
    agent.result.stdout = lines(decide('select_component', 'Card'), decide('select_component', 'Hero'));
    const db = openPipelineDb();
    db.exec(
      `CREATE TRIGGER fail_on_hero BEFORE UPDATE ON raw_components WHEN NEW.name = 'Hero' BEGIN SELECT RAISE(ABORT, 'forced failure'); END`,
    );
    db.close();
    const before = statuses();

    await expect(runSelection(options())).rejects.toThrow(/forced failure/);

    expect(statuses()).toEqual(before);
  });
});
