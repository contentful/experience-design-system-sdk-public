import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectValidCdf, expectValidTokens } from './cdf.js';
import { startFakeAgent, type FakeAgent } from './fake-agent.js';
import { startFakeContentful, type FakeContentful, type FakeSpace } from './fake-contentful.js';
import { setEnv } from './env.js';
import { startImport, type ImportSession } from './harness.js';
import {
  acceptEverythingInReview,
  acceptEverythingInScopeGate,
  backToStart,
  chooseWhatToImport,
  continueWithSavedCredentials,
  enterCredentials,
  confirmScan,
  enterProjectPath,
  enterTokenFile,
  saveAndPush,
} from './steps.js';
import { createWorld, type ImportWorld } from './world.js';

/** The fixture's Button has four props and its size is a fixed set of values, so that is what the push must carry. */
function expectButtonFromFixtureWasPushed(contentful: FakeContentful): void {
  type Properties = Record<string, { $type: string; $values?: string[] }>;
  const pushed = contentful.pushed[0];
  expect(pushed, 'nothing was pushed').toBeDefined();
  const button = (pushed!['Button'] as { $properties: Properties }).$properties;
  expect(Object.keys(button).sort()).toEqual(['color', 'label', 'size', 'url']);
  expect(button['size']).toMatchObject({ $type: 'string', $values: ['lg', 'md', 'sm'] });
}

// End-to-end import scenarios: the real app, driven by keystrokes, against the fixture project. Only the agent and
// Contentful are faked (see fake-agent.ts and fake-contentful.ts). Run one with `-t "tokens only"`.
describe('import scenarios', () => {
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

  it('both: tokens and components import end to end, and the saved CDF is valid', async () => {
    await chooseWhatToImport(app, 'both');
    await enterProjectPath(app, world.projectDir);
    await enterTokenFile(app, world.tokensFile);
    await confirmScan(app);
    await enterCredentials(app, contentful);

    await acceptEverythingInScopeGate(app, 6);
    await acceptEverythingInReview(app);
    await saveAndPush(app);
    await app.waitForText('Done!');
    expect(app.screen()).toContain('6 Components created');
    expect(app.screen()).toContain('22 Design Tokens created');
    expect(app.screen()).toContain('Push result: 28/28 succeeded');

    // Token generation runs alongside extraction, so the order of the agent's calls is not fixed.
    expect((await agent.calls()).sort()).toEqual(
      ['generate-tokens', 'map-tokens', 'select', ...Array(6).fill('generate-components')].sort(),
    );
    expectButtonFromFixtureWasPushed(contentful);
    await expectValidCdf(world.outDir);
    await expectValidTokens(world.outDir);
  }, 90_000);

  it('components only: components import end to end, and the saved CDF is valid', async () => {
    await chooseWhatToImport(app, 'components');
    await enterProjectPath(app, world.projectDir);
    await confirmScan(app);
    await enterCredentials(app, contentful);

    // Extraction finds the fixture's six components and the user accepts them all.
    await acceptEverythingInScopeGate(app, 6);

    // The agent classifies each component, the user accepts the result, and the import saves and pushes it.
    await acceptEverythingInReview(app);
    await saveAndPush(app);
    await app.waitForText('Done!');
    expect(app.screen()).toContain('6 Components created');
    expect(app.screen()).toContain('Push result: 6/6 succeeded');

    expect(await agent.calls()).toEqual(['select', ...Array(6).fill('generate-components')]);
    expect(Object.keys(contentful.pushed[0] ?? {}).filter((key) => !key.startsWith('$'))).toEqual(
      expect.arrayContaining(['Button', 'Flex', 'Image', 'SiteFooter', 'SiteHeader', 'Text']),
    );
    expectButtonFromFixtureWasPushed(contentful);
    await expectValidCdf(world.outDir);
  }, 90_000);

  it('a component that still fails after its retries is held in review with its reason, and its siblings generate', async () => {
    const restore = setEnv({ FAKE_AGENT_FAIL: 'Button' });
    try {
      await chooseWhatToImport(app, 'components');
      await enterProjectPath(app, world.projectDir);
      await confirmScan(app);
      await enterCredentials(app, contentful);
      await acceptEverythingInScopeGate(app, 6);

      await app.waitForText('FIELD EDITOR');
      await app.waitForText('Generation needs attention: 1 component could not pass validation after retries.');
      await app.press('down');
      await app.waitForText(
        'Button: Generation preflight failed: Slot "ghost" does not exist in the extracted component.',
      );
      expect((await agent.calls()).filter((call) => call.startsWith('validate'))).toEqual([
        'validate invalid',
        'validate invalid',
      ]);
      expect((await agent.calls()).filter((call) => call === 'generate-components')).toHaveLength(7);
    } finally {
      restore();
    }
  }, 90_000);

  it('components with a connected space:the space is stored as rows, no entities or inventory file is written, and generation reads through the read tool', async () => {
    await contentful.stop();
    const space = JSON.parse(await readFile(new URL('./fixtures/space.json', import.meta.url), 'utf8')) as FakeSpace;
    contentful = await startFakeContentful(space);
    await chooseWhatToImport(app, 'components');
    await enterProjectPath(app, world.projectDir);
    await confirmScan(app);
    await enterCredentials(app, contentful);
    await acceptEverythingInScopeGate(app, 6);
    await acceptEverythingInReview(app);
    await saveAndPush(app);
    await app.waitForText('Done!');

    expect(contentful.requests.filter((request) => /^GET .*\/(components|design_tokens)$/.test(request))).toHaveLength(
      2,
    );
    const written = await readdir(world.outDir, { recursive: true });
    expect(
      written.filter((file) => file.endsWith('.existing-entities.json') || file.includes('space-inventory')),
    ).toEqual([]);
    const db = new DatabaseSync(world.pipelineDb, { readOnly: true });
    try {
      expect(db.prepare('SELECT component_id, name FROM remote_components ORDER BY position').all()).toEqual([
        { component_id: 'remote:spaceButton', name: 'Button' },
        { component_id: 'remote:spaceCard', name: 'Card' },
      ]);
      expect(db.prepare('SELECT token_id FROM remote_tokens ORDER BY position').all()).toEqual([
        { token_id: 'remote:brandPrimary' },
        { token_id: 'remote:spacingMd' },
      ]);
      expect(
        db
          .prepare("SELECT count(*) AS n FROM agent_reads WHERE op = 'component' AND call_id LIKE 'components:%'")
          .get(),
      ).toEqual({ n: 6 });
    } finally {
      db.close();
    }
  }, 90_000);

  it('a second import in the same session shows the scope gate again and generates only what it accepts', async () => {
    await chooseWhatToImport(app, 'components');
    await enterProjectPath(app, world.projectDir);
    await confirmScan(app);
    await enterCredentials(app, contentful);
    await acceptEverythingInScopeGate(app, 6);
    await acceptEverythingInReview(app);
    await saveAndPush(app);
    await app.waitForText('Done!');
    await backToStart(app);

    await chooseWhatToImport(app, 'components');
    await enterProjectPath(app, world.projectDir);
    await confirmScan(app);
    await continueWithSavedCredentials(app);

    await app.waitForText('Undecided 6');
    await app.type('a');
    await app.waitForText('Accepted 1/6');
    await app.type('f');
    await app.waitForText('Preview: 1 new');
    expect(app.screen()).toContain('Button');
    expect(app.screen()).not.toContain('SiteFooter');

    expect(await agent.calls()).toEqual([
      'select',
      ...Array(6).fill('generate-components'),
      'select',
      'generate-components',
    ]);
    expect(existsSync(join(world.outDir, '.contentful', 'agent-replies.sqlite'))).toBe(false);
  }, 120_000);

  it('accepting nothing at the scope gate generates nothing and says no components were selected', async () => {
    await chooseWhatToImport(app, 'components');
    await enterProjectPath(app, world.projectDir);
    await confirmScan(app);
    await enterCredentials(app, contentful);

    await app.waitForText('Undecided 6');
    await app.type('f');
    await app.waitForText('No components were selected');

    expect(await agent.calls()).toEqual(['select']);
    expect(contentful.pushed).toHaveLength(0);
  }, 60_000);

  it('tokens only: tokens import end to end, and the saved CDF is valid', async () => {
    await chooseWhatToImport(app, 'tokens');
    await enterTokenFile(app, world.tokensFile);
    await enterCredentials(app, contentful);

    // The agent turns the fixture's token file into tokens, and the user reviews them.
    await app.waitForText('22 tokens generated');
    await app.press('enter');

    // The import shows what it is about to create, and pushes when asked.
    await app.waitForText('22 design tokens will be created');
    await app.press('enter');
    await app.waitForText('22 Design Tokens created');
    expect(app.screen()).toContain('Push result: 22/22 succeeded');

    expect(await agent.calls()).toEqual(['generate-tokens']);
    expect(contentful.pushed).toHaveLength(1);
    await expectValidCdf(world.outDir);
    await expectValidTokens(world.outDir);
  }, 60_000);
});
