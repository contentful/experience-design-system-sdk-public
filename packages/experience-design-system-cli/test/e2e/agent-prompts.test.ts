import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startFakeAgent, type FakeAgent } from './fake-agent.js';
import { startFakeContentful, type FakeContentful } from './fake-contentful.js';
import { startImport, type ImportSession } from './harness.js';
import {
  acceptEverythingInReview,
  acceptEverythingInScopeGate,
  chooseWhatToImport,
  confirmScan,
  enterCredentials,
  enterProjectPath,
  enterTokenFile,
  saveAndPush,
} from './steps.js';
import { createWorld, type ImportWorld } from './world.js';

const normalize = (prompt: string): string =>
  prompt
    .replace(/READ stands for: .*/g, 'READ stands for: <READ>')
    .replace(/\/(private\/)?var\/folders\/[^\s"'`]*?\/T\/e2e-[a-z]+-[A-Za-z0-9]+/g, '<TMP>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<UUID>')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<TS>')
    .replace(/\b[0-9a-f]{12}\b/g, '<ID>');

describe('agent prompts', () => {
  let world: ImportWorld;
  let agent: FakeAgent;
  let contentful: FakeContentful;
  let app: ImportSession;

  beforeEach(async () => {
    world = await createWorld();
    agent = await startFakeAgent();
    contentful = await startFakeContentful();
    app = await startImport();
  }, 60_000);

  afterEach(async () => {
    await app.stop();
    await contentful.stop();
    await agent.stop();
    await world.remove();
  });

  it('sends the same prompt to each agent on a full import', async () => {
    await chooseWhatToImport(app, 'both');
    await enterProjectPath(app, world.projectDir);
    await enterTokenFile(app, world.tokensFile);
    await confirmScan(app);
    await enterCredentials(app, contentful);
    await acceptEverythingInScopeGate(app, 6);
    await acceptEverythingInReview(app);
    await saveAndPush(app);
    await app.waitForText('Done!');

    const prompts = await agent.prompts();
    const only = (skill: string, match = ''): string => {
      const found = prompts.filter((entry) => entry.skill === skill && entry.prompt.includes(match));
      expect(found, `${skill} ${match}`).toHaveLength(1);
      return normalize(found[0]!.prompt);
    };
    await expect(only('selectComponents')).toMatchFileSnapshot('__snapshots__/prompts/selection.txt');
    const db = new DatabaseSync(world.pipelineDb, { readOnly: true });
    try {
      const reads = db
        .prepare("SELECT call_id, op FROM agent_reads WHERE call_id LIKE 'select:%' ORDER BY read_id")
        .all();
      expect(reads.map((row) => ({ ...row }))).toEqual(
        Array.from({ length: 6 }, () => ({ call_id: 'select:selection:1', op: 'component' })),
      );
    } finally {
      db.close();
    }
    const generate = new Set(
      prompts.filter((entry) => entry.skill === 'generateComponents').map((entry) => entry.prompt),
    );
    expect(generate.size).toBe(1);
    await expect(normalize([...generate][0]!)).toMatchFileSnapshot('__snapshots__/prompts/generate-components.txt');
    await expect(only('generateTokens')).toMatchFileSnapshot('__snapshots__/prompts/tokens.txt');
    await expect(only('mapTokens')).toMatchFileSnapshot('__snapshots__/prompts/map-tokens.txt');
  }, 90_000);
});
