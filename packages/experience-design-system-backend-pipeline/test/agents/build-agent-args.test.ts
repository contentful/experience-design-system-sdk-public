import { describe, expect, it } from 'vitest';
import { buildArgs } from '../../src/agents/helpers/build-agent-args.js';

describe('buildArgs', () => {
  it('grants Claude read access to each readable directory without consuming the prompt', () => {
    const args = buildArgs('claude', 'Generate Card', undefined, false, false, undefined, ['/runs/import-1']);

    expect(args.slice(0, 2)).toEqual(['--print', '--add-dir=/runs/import-1']);
    expect(args.at(-1)).toBe('Generate Card');
  });

  it('limits Claude to the named built-in tools, passed as one value, and to no MCP servers', () => {
    const args = buildArgs(
      'claude',
      'Generate Card',
      undefined,
      false,
      false,
      undefined,
      [],
      ['Read', 'Grep', 'Glob'],
      true,
    );

    expect(args.slice(0, 3)).toEqual(['--print', '--tools=Read,Grep,Glob', '--strict-mcp-config']);
    expect(args.at(-1)).toBe('Generate Card');
  });

  it('replaces the Claude tool list with the read command grant when one is given', () => {
    const grant = ['--tools=Bash', '--allowedTools=Bash(eds read:*)', '--permission-mode', 'dontAsk'];
    const args = buildArgs('claude', 'Generate Card', undefined, false, false, undefined, [], ['Read'], true, grant);

    expect(args.slice(0, 6)).toEqual(['--print', ...grant, '--strict-mcp-config']);
    expect(args).not.toContain('--tools=Read');
  });

  it('replaces Copilot allow-all-tools with the read command grant when one is given', () => {
    const grant = ['--allow-tool=shell(eds read)'];
    const args = buildArgs('copilot', 'Generate Card', undefined, false, false, undefined, [], undefined, false, grant);

    expect(args).toContain('--allow-tool=shell(eds read)');
    expect(args).not.toContain('--allow-all-tools');
  });

  it('keeps Copilot allow-all-tools without a grant', () => {
    expect(buildArgs('copilot', 'Generate Card')).toContain('--allow-all-tools');
  });

  it('starts Codex without its optional features or the project AGENTS.md, as config overrides', () => {
    const args = buildArgs('codex', 'Generate Card', 'gpt-6-luna', false, false, { id: undefined });

    const overrides = args.flatMap((arg, index) => (args[index - 1] === '-c' ? [arg] : []));
    expect(overrides).toEqual(
      expect.arrayContaining([
        'features.plugins=false',
        'features.apps=false',
        'features.memories=false',
        'features.image_generation=false',
        'features.browser_use=false',
        'features.computer_use=false',
        'features.in_app_browser=false',
        'features.tool_suggest=false',
        'features.skill_search=false',
        'features.goals=false',
        'project_doc_max_bytes=0',
      ]),
    );
    expect(args).not.toContain('--disable');
    expect(args.slice(-2)).toEqual(['--json', 'Generate Card']);
  });

  it('keeps the setup overrides when Codex resumes a conversation', () => {
    const args = buildArgs('codex', 'Continue', undefined, true, false, { id: 'thread-1' });

    expect(args.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(args).toContain('project_doc_max_bytes=0');
    expect(args.slice(-2)).toEqual(['thread-1', '-']);
  });

  it('leaves the other agents without Codex config overrides', () => {
    expect(buildArgs('claude', 'Generate Card', undefined, false, false)).not.toContain('project_doc_max_bytes=0');
  });
});
