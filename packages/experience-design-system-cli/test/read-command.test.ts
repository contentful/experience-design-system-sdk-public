import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  getOrCreateSession,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '@contentful/experience-design-system-backend-pipeline';
import { createProgram } from '../program.js';
import { registerReadCommand } from '../src/commands/read.js';

const analytics = vi.hoisted(() => ({ start: vi.fn(), complete: vi.fn(), setting: vi.fn() }));
vi.mock('@contentful/experience-design-system-backend-pipeline', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  noteCommandStart: analytics.start,
  completeActiveCommand: analytics.complete,
}));
vi.mock('../src/tui/settings/opt-in-analytics/analytics-store.js', () => ({ readAnalyticsSetting: analytics.setting }));

const binary = join(
  dirname(createRequire(import.meta.url).resolve('@contentful/experience-design-system-backend-pipeline')),
  '../tools/read.mjs',
);
let directory: string;
let dbPath: string;
let sessionId: string;
let ids: Record<string, string>;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'read-command-'));
  dbPath = join(directory, 'pipeline.db');
  const db = openPipelineDb(dbPath);
  sessionId = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  storeRawComponents(
    db,
    sessionId,
    ['Card', 'Item'].map((name) => ({ name, source: `${name}.tsx`, framework: 'react', props: [], slots: [] })),
  );
  ids = Object.fromEntries(
    loadRawComponents(db, sessionId).map((component) => [component.name, component.component_id]),
  );
  db.prepare(
    "INSERT INTO component_links (session_id, parent_id, kind, slot_name, child_id, decided_by) VALUES (?, ?, 'slot', 'children', ?, 'host')",
  ).run(sessionId, ids.Card!, ids.Item!);
  db.close();
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const program = new Command().exitOverride();
  registerReadCommand(program);
  let stdout = '';
  let stderr = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((stdout += String(chunk)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => ((stderr += String(chunk)), true));
  await program.parseAsync(['node', 'experiences', 'read', ...args]);
  vi.restoreAllMocks();
  return { stdout, stderr, exitCode: Number(process.exitCode ?? 0) };
}

function runBinary(args: string[]) {
  return spawnSync(process.execPath, [binary, ...args], {
    encoding: 'utf8',
    env: { ...process.env, EDS_PIPELINE_DB_PATH: dbPath, EDS_SESSION_ID: sessionId },
  });
}

it('prints what the read binary prints, for a result and for an error', async () => {
  vi.stubEnv('EDS_PIPELINE_DB_PATH', dbPath);
  vi.stubEnv('EDS_SESSION_ID', '');
  for (const args of [
    ['tree', ids.Card!, '--both'],
    ['component', 'unknown-id'],
    ['tree', ids.Card!, '--up', '+', 'component', 'unknown-id'],
  ]) {
    const cli = await runCli([...args, '--session', sessionId]);
    const binaryRun = runBinary(args);
    expect(cli).toEqual({ stdout: binaryRun.stdout, stderr: binaryRun.stderr, exitCode: binaryRun.status });
  }
  expect(JSON.parse((await runCli(['tree', ids.Card!, '--session', sessionId])).stdout).down).toEqual([
    { depth: 1, parent: ids.Card, kind: 'slot', slot: 'children', child: ids.Item },
  ]);
});

it('exits non-zero on a failed read without reporting a command', async () => {
  vi.stubEnv('EDS_PIPELINE_DB_PATH', dbPath);
  vi.stubEnv('EDS_SESSION_ID', sessionId);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  await createProgram().exitOverride().parseAsync(['node', 'experiences', 'read', 'component', 'unknown-id']);
  expect(process.exitCode).toBe(1);
  expect(analytics.setting).not.toHaveBeenCalled();
  expect(analytics.start).not.toHaveBeenCalled();
  expect(analytics.complete).not.toHaveBeenCalled();
});
