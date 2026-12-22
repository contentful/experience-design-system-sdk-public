import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startFakeAgent, type FakeAgent } from './fake-agent.js';
import { startFakeContentful, type FakeContentful } from './fake-contentful.js';
import { startImport, type ImportSession } from './harness.js';
import {
  acceptEverythingInReview,
  acceptEverythingInScopeGate,
  backToStart,
  chooseWhatToImport,
  confirmScan,
  continueWithSavedCredentials,
  enterCredentials,
  enterProjectPath,
  enterTokenFile,
  saveAndPush,
} from './steps.js';
import { createWorld, type ImportWorld } from './world.js';

describe('quick resume', () => {
  let world: ImportWorld;
  let agent: FakeAgent;
  let contentful: FakeContentful;
  let app: ImportSession;

  beforeEach(async () => {
    world = await createWorld({ experimental: { quickResume: true } });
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

  const importEverything = async (credentials: () => Promise<void>): Promise<void> => {
    await chooseWhatToImport(app, 'both');
    await enterProjectPath(app, world.projectDir);
    await enterTokenFile(app, world.tokensFile);
    await confirmScan(app);
    await credentials();
    await acceptEverythingInScopeGate(app, 6);
    await acceptEverythingInReview(app);
    await saveAndPush(app);
    await app.waitForText('Done!');
  };

  it('a second import of the same project asks the agent nothing and pushes the same result', async () => {
    await importEverything(() => enterCredentials(app, contentful));
    const firstCalls = await agent.calls();
    await backToStart(app);

    await importEverything(() => continueWithSavedCredentials(app));

    expect(firstCalls).toHaveLength(9);
    expect(await agent.calls()).toEqual(firstCalls);
    expect(contentful.pushed).toHaveLength(2);
    expect(contentful.pushed[1]).toEqual(contentful.pushed[0]);

    const db = new DatabaseSync(process.env['EDS_PIPELINE_DB_PATH']!);
    const reused = db.prepare('SELECT agent, COUNT(*) AS calls FROM agent_calls WHERE reused = 1 GROUP BY agent').all();
    db.close();
    expect(Object.fromEntries(reused.map((row) => [row['agent'], row['calls']]))).toEqual({
      components: 6,
      'map-tokens': 1,
      select: 1,
      tokens: 1,
    });
  }, 150_000);
});
