import { describe, expect, it } from 'vitest';
import { readCommandGrant } from '../../src/agents/helpers/read-command-grant.js';

const command = 'node /opt/eds/dist/tools/read.mjs';

describe('readCommandGrant', () => {
  it('limits Claude to Bash on the read command, with only user settings and no MCP servers', () => {
    expect(readCommandGrant('claude', command)).toEqual({
      args: [
        '--tools=Bash',
        `--allowedTools=Bash(${command}:*)`,
        '--permission-mode',
        'dontAsk',
        '--setting-sources',
        'user',
        '--strict-mcp-config',
      ],
      env: {},
    });
  });

  it('limits opencode through an inline config that denies everything but the read command', () => {
    const grant = readCommandGrant('opencode', command);

    expect(grant.args).toEqual([]);
    expect(grant.env['OPENCODE_DISABLE_PROJECT_CONFIG']).toBe('1');
    expect(JSON.parse(grant.env['OPENCODE_CONFIG_CONTENT'] ?? '')).toEqual({
      permission: {
        '*': 'deny',
        read: 'deny',
        edit: 'deny',
        write: 'deny',
        apply_patch: 'deny',
        glob: 'deny',
        grep: 'deny',
        list: 'deny',
        lsp: 'deny',
        skill: 'deny',
        task: 'deny',
        todowrite: 'deny',
        webfetch: 'deny',
        websearch: 'deny',
        external_directory: 'deny',
        doom_loop: 'deny',
        question: 'deny',
        bash: { '*': 'deny', [`${command} *`]: 'allow' },
      },
    });
  });

  it('allows Copilot only the read command as a shell tool', () => {
    expect(readCommandGrant('copilot', command)).toEqual({ args: [`--allow-tool=shell(${command})`], env: {} });
  });

  it.each(['codex', 'cursor'] as const)('adds no grant for %s, which has no per-call command allowlist', (agent) => {
    expect(readCommandGrant(agent, command)).toEqual({ args: [], env: {} });
  });

  it.each(['node ./dist/tools/read.mjs', 'node /opt/eds/read.js', 'node /opt/@scope/pkg+1/read_v2.mjs'])(
    'accepts the read command %j made of safe path tokens',
    (good) => {
      expect(() => readCommandGrant('claude', good)).not.toThrow();
    },
  );

  it.each([
    '',
    ' node read.mjs',
    'node  read.mjs',
    'node read.mjs\nrm -rf /',
    'node read.mjs:*',
    'node read.mjs)',
    'node (read).mjs',
    'node read*.mjs',
    'node "/opt/my tools/read.mjs"',
    "node '/opt/read.mjs'",
    'node read.mjs; touch x',
    'node',
    'node -e',
    '/usr/local/bin/eds-read',
    'node read.mjs extra',
    'node read.ts',
    'node --import x.mjs',
    'node -r ./read.js',
    '-node read.mjs',
  ])('rejects the read command %j before it reaches a permission pattern', (bad) => {
    expect(() => readCommandGrant('claude', bad)).toThrow(
      'Read command must be a runner and a .js or .mjs script, as path tokens of letters, digits and ._/@+- that do not start with -',
    );
  });
});
