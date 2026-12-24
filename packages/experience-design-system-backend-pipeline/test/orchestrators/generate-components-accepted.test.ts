import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import * as sessionDb from '../../src/persistence/src/session/repositories/db.js';
import {
  getOrCreateSession,
  loadRawComponents,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { replaceRemoteEntities } from '../../src/persistence/src/session/repositories/remote-entities.js';
import { spaceWithComponents } from '../helpers/space-entities.js';
import { runGenerateComponentsSession } from '../../src/orchestrators/run-generate-components-session/run-generate-components-session.js';

vi.mock('../../src/agents/invoker/create-local-cli-agent-invoker.js', () => ({
  createLocalCliAgentInvoker: () => ({}),
}));
vi.mock('../../src/orchestrators/run-generate-components-session/helpers/resolve-generate-prompt.js', () => ({
  resolveGeneratePrompt: async () => ({}),
}));
const inventories = vi.hoisted(() => [] as Array<string | undefined>);
const generated = vi.hoisted(() => [] as string[]);

vi.mock('../../src/orchestrators/run-generate-components-session/helpers/run-one-generate-component.js', () => ({
  runOneGenerateComponent: async (
    context: { spaceInventory?: { directory: string } },
    component: { name: string; source: string },
  ) => {
    inventories.push(context.spaceInventory?.directory);
    generated.push(`${component.name}:${component.source}`);
    return { componentName: component.name, failed: false, renamedSlotsCount: 0 };
  },
}));

describe('which components generation runs for', () => {
  let db: DatabaseSync;
  let sessionId: string;

  beforeEach(() => {
    generated.length = 0;
    db = sessionDb.openPipelineDb(':memory:');
    vi.spyOn(sessionDb, 'openPipelineDb').mockReturnValue(db);
    vi.spyOn(db, 'close').mockImplementation(() => {});
    sessionId = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
    storeRawComponents(
      db,
      sessionId,
      [
        ['Button', 'Button'],
        ['Card', 'Card'],
        ['Helper', 'Helper'],
        ['Button', 'legacy/Button'],
      ].map(([name, source]) => ({ name: name!, source: source!, framework: 'react', props: [], slots: [] })),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  const generate = (acceptedIds: string[]) =>
    runGenerateComponentsSession({ sessionId, acceptedIds, agent: 'codex', promptOverrides: [] });
  const idOf = (source: string): string =>
    loadRawComponents(db, sessionId).find((component) => component.source === source)!.component_id;

  it('generates exactly the accepted components', async () => {
    const response = await generate([idOf('Card'), idOf('Button')]);
    expect(generated.sort()).toEqual(['Button:Button', 'Card:Card']);
    expect(response.emptySession).toBe(false);
  });

  it('generates one of two components that share a name when only that one is accepted', async () => {
    const response = await generate([idOf('legacy/Button')]);
    expect(generated).toEqual(['Button:legacy/Button']);
    expect(response.results.map((result) => result.componentName)).toEqual(['Button']);
  });

  it('generates both components that share a name when both are accepted', async () => {
    const response = await generate([idOf('Button'), idOf('legacy/Button')]);
    expect(generated.sort()).toEqual(['Button:Button', 'Button:legacy/Button']);
    expect(response.results.map((result) => result.componentName).sort()).toEqual(['Button', 'LegacyButton']);
  });

  it('generates nothing when nothing was accepted', async () => {
    const response = await generate([]);
    expect(response.results).toEqual([]);
    expect(response.emptySession).toBe(true);
  });

  it('generates nothing when none of the accepted components are in the session', async () => {
    const response = await generate(['Missing']);
    expect(response.results).toEqual([]);
    expect(response.emptySession).toBe(true);
  });

  it('generates without reuse when the reply store cannot be opened', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-replies-'));
    const file = join(dir, 'agent-replies.sqlite');
    writeFileSync(file, 'not a database');

    const response = await runGenerateComponentsSession({
      sessionId,
      acceptedIds: [idOf('Card')],
      agent: 'codex',
      promptOverrides: [],
      agentReplies: { file, projectPath: dir },
    });
    rmSync(dir, { recursive: true, force: true });

    expect(response.results.map((result) => result.componentName)).toEqual(['Card']);
  });

  it('writes the space inventory in the stable folder it is given, not beside this run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'space-inventory-root-'));
    inventories.length = 0;
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['remote-card']));

    await runGenerateComponentsSession({
      sessionId,
      acceptedIds: [idOf('Card')],
      agent: 'codex',
      promptOverrides: [],
      spaceInventoryRoot: join(dir, 'stable'),
    });
    rmSync(dir, { recursive: true, force: true });

    expect(inventories.map((directory) => directory && dirname(directory))).toEqual([
      join(dir, 'stable', 'space-inventory'),
    ]);
  });
});
