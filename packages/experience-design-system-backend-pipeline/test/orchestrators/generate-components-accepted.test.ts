import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import * as sessionDb from '../../src/persistence/src/session/repositories/db.js';
import {
  getOrCreateSession,
  loadRawComponents,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { replaceRemoteEntities } from '../../src/persistence/src/session/repositories/remote-entities.js';
import { prepareSlotLinkWrite } from '../../src/persistence/src/session/repositories/component-links.js';
import { spaceWithComponents } from '../helpers/space-entities.js';
import { runGenerateComponentsSession } from '../../src/orchestrators/run-generate-components-session/run-generate-components-session.js';

vi.mock('../../src/agents/invoker/create-local-cli-agent-invoker.js', () => ({
  createLocalCliAgentInvoker: () => ({}),
}));
vi.mock('../../src/orchestrators/run-generate-components-session/helpers/resolve-generate-prompt.js', () => ({
  resolveGeneratePrompt: async () => ({}),
}));
const contexts = vi.hoisted(
  () =>
    [] as Array<{
      prompt: {
        text: string;
        inputs: { readToolUsageInline: string; space: { components: number; tokens: number } | null };
      };
    }>,
);
const generated = vi.hoisted(() => [] as string[]);

vi.mock('../../src/orchestrators/run-generate-components-session/helpers/run-one-generate-component.js', () => ({
  runOneGenerateComponent: async (context: (typeof contexts)[number], component: { name: string; source: string }) => {
    contexts.push(context);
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

  it('generates the children of a component before it', async () => {
    const link = prepareSlotLinkWrite(db);
    link(sessionId, idOf('Card'), 'children', idOf('Button'), 'host');
    link(sessionId, idOf('Button'), 'icon', idOf('Helper'), 'host');
    const response = await generate([idOf('Card'), idOf('Button'), idOf('Helper')]);
    expect(generated).toEqual(['Helper:Helper', 'Button:Button', 'Card:Card']);
    expect(response.results.map((result) => result.componentName)).toEqual(['Button', 'Card', 'Helper']);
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

  it('gives the read tool, adding the space reads only for a connected space', async () => {
    contexts.length = 0;
    await runGenerateComponentsSession({ sessionId, acceptedIds: [idOf('Card')], agent: 'codex', promptOverrides: [] });
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['remote-card']));
    await runGenerateComponentsSession({ sessionId, acceptedIds: [idOf('Card')], agent: 'codex', promptOverrides: [] });

    const [offline, connected] = contexts.map((context) => context.prompt.inputs);
    expect(offline!.space).toBeNull();
    expect(offline!.readToolUsageInline).toContain('READ work');
    expect(offline!.readToolUsageInline).toContain('READ component COMPONENT_ID');
    expect(offline!.readToolUsageInline).not.toContain('READ remote_similar');
    expect(offline!.readToolUsageInline).not.toContain('batch');
    expect(connected!.space).toEqual({ components: 1, tokens: 0 });
    expect(connected!.readToolUsageInline).toContain('READ remote_similar');
    expect(connected!.readToolUsageInline).toContain('READ remote_diff');
  });

  it('leaves out the space reads for a connected space with no components or tokens', async () => {
    contexts.length = 0;
    replaceRemoteEntities(db, sessionId, spaceWithComponents([]));
    await runGenerateComponentsSession({ sessionId, acceptedIds: [idOf('Card')], agent: 'codex', promptOverrides: [] });

    expect(contexts[0]!.prompt.inputs.space).toBeNull();
    expect(contexts[0]!.prompt.inputs.readToolUsageInline).not.toContain('READ remote_similar');
    expect(contexts[0]!.prompt.inputs.readToolUsageInline).not.toContain('READ tokens');
  });

  it('writes no space inventory for a connected space', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generation-cwd-'));
    const cwd = process.cwd();
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['remote-card']));
    process.chdir(dir);
    try {
      await runGenerateComponentsSession({
        sessionId,
        acceptedIds: [idOf('Card')],
        agent: 'codex',
        promptOverrides: [],
      });
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
