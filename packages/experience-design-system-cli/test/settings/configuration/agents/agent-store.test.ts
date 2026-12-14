import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  emptyAgents,
  readAgentConfig,
  writeAgentConfig,
} from '../../../../src/tui/settings/configuration/agents/agent-store.js';

// The agent settings share config.json with the credentials, so the point of these tests is what a save does to the
// rest of the file, and that the two keys the import reads (agent, agentModel) always agree with the new section.
describe('the agent settings in config.json', () => {
  let home: string;
  let previousHome: string | undefined;
  const file = () => join(home, 'config.json');
  const onDisk = async () => JSON.parse(await readFile(file(), 'utf8')) as Record<string, unknown>;
  const seed = (settings: Record<string, unknown>) => writeFile(file(), JSON.stringify(settings));

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'agent-store-'));
    previousHome = process.env.EDS_HOME;
    process.env.EDS_HOME = home;
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.EDS_HOME;
    else process.env.EDS_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  describe('writing', () => {
    // `defaultChosen` is true unless a test says otherwise: most of these are about a user who picked an agent.
    const config = (
      defaultAgent: 'claude' | 'codex',
      models: Partial<Record<string, string>> = {},
      defaultChosen = true,
    ) => {
      const agents = emptyAgents();
      for (const [name, model] of Object.entries(models))
        agents[name as keyof typeof agents] = { model: model ?? '', binary: '' };
      return { defaultAgent, defaultChosen, agents };
    };

    it('keeps the credentials and every other setting', async () => {
      await seed({ spaceId: 's', cmaToken: 'secret', analyticsDisabled: true, debugMode: { enabled: true }, extra: 1 });

      await writeAgentConfig(config('codex', { codex: 'gpt-5' }));

      expect(await onDisk()).toMatchObject({
        spaceId: 's',
        cmaToken: 'secret',
        analyticsDisabled: true,
        debugMode: { enabled: true },
        extra: 1,
      });
    });

    it('writes the default agent to `agent` and its model to `agentModel`, which is what the import reads', async () => {
      await writeAgentConfig(config('codex', { codex: 'gpt-5', claude: 'sonnet' }));

      expect(await onDisk()).toMatchObject({ agent: 'codex', agentModel: 'gpt-5' });
    });

    it('does not pin the default agent for someone who never chose one, so a later default still reaches them', async () => {
      // Saving only a Codex model must not write `agent: "claude"` (or any `agentModel`) into config.json.
      await seed({ spaceId: 's' });
      const loaded = await readAgentConfig();
      loaded.agents.codex = { model: 'gpt-5', binary: '' };

      await writeAgentConfig(loaded);

      const saved = await onDisk();
      expect(saved).not.toHaveProperty('agent');
      expect(saved).not.toHaveProperty('agentModel');
      expect(saved['agents']).toEqual({ codex: { model: 'gpt-5' } });
    });

    it('removes `agentModel` when the default agent has no model, so a stale one is not used', async () => {
      await seed({ agent: 'claude', agentModel: 'sonnet' });

      await writeAgentConfig(config('codex', { claude: 'sonnet' }));

      const saved = await onDisk();
      expect(saved['agent']).toBe('codex');
      expect(saved).not.toHaveProperty('agentModel');
    });
  });
});
