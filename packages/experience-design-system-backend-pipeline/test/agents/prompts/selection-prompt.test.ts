import { describe, expect, it } from 'vitest';
import { buildPrompt } from '../../../src/agents/prompts/build-prompt.js';
import { sessionReadUsage } from '../../../src/source-evidence/indexed-evidence/read-command.js';

const keys = [
  { id: 'a1b2c3d4e5f6', key: 'FormsButton', file: 'src/forms/Button.tsx' },
  { id: 'f6e5d4c3b2a1', key: 'Button', file: 'src/nav/Button.tsx' },
];

const selectionPrompt = () =>
  buildPrompt({
    skill: 'select',
    mode: 'autonomous',
    outDir: '/tmp/out',
    componentKeysInline: JSON.stringify(keys),
    readToolCommand: 'node read.mjs',
    readToolUsageInline: sessionReadUsage('READ', ['component', 'source', 'importers']),
  });

describe('selection prompt', () => {
  it('lists only the given read operations and no batch command', async () => {
    const prompt = await selectionPrompt();
    expect(prompt.match(/^READ \w+/gm)).toEqual([
      'READ component',
      'READ source',
      'READ importers',
      'READ work',
      'READ OP',
    ]);
    expect(prompt).not.toContain('batch');
    expect(prompt).toContain(
      'shell variables, loops, pipes, redirects and commands joined with ;, && or || are denied',
    );
  });

  it('gives the agent component keys and the read operations', async () => {
    await expect(await selectionPrompt()).toMatchFileSnapshot('__snapshots__/selection-prompt.txt');
  });

  it('keeps same-name components apart by id and export key', async () => {
    const prompt = await selectionPrompt();
    expect(prompt).toContain('{"id":"a1b2c3d4e5f6","key":"FormsButton","file":"src/forms/Button.tsx"}');
    expect(prompt).toContain('{"id":"f6e5d4c3b2a1","key":"Button","file":"src/nav/Button.tsx"}');
  });

  it('prefills no component evidence', async () => {
    const prompt = await selectionPrompt();
    expect(prompt).not.toContain('Raw component data');
    expect(prompt).not.toContain('"props"');
    expect(prompt).not.toContain('"slots"');
    expect(prompt).toContain('READ stands for: node read.mjs');
    expect(prompt).toContain('READ component COMPONENT_ID');
  });
});
