import type { AgentName } from '../types/agent-name.js';

export interface AgentCommandGrant {
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

const WORD = '[A-Za-z0-9._/@+][A-Za-z0-9._/@+-]*';
const SAFE_COMMAND = new RegExp(`^${WORD}( ${WORD})* ${WORD}\\.m?js$`);
export const GRANTABLE_COMMAND_WORD = new RegExp(`^${WORD}$`);

const OPENCODE_DENIED_TOOLS = [
  'read',
  'edit',
  'write',
  'apply_patch',
  'glob',
  'grep',
  'list',
  'lsp',
  'skill',
  'task',
  'todowrite',
  'webfetch',
  'websearch',
  'external_directory',
  'doom_loop',
  'question',
] as const;

export function readCommandGrant(agent: AgentName, command: string): AgentCommandGrant {
  if (!SAFE_COMMAND.test(command))
    throw new Error(
      'Read command must be a runner and a .js or .mjs script, as path tokens of letters, digits and ._/@+- that do not start with -',
    );
  switch (agent) {
    case 'claude':
      return {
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
      };
    case 'opencode':
      return {
        args: [],
        env: {
          OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            permission: {
              '*': 'deny',
              ...Object.fromEntries(OPENCODE_DENIED_TOOLS.map((tool) => [tool, 'deny'])),
              bash: { '*': 'deny', [`${command} *`]: 'allow' },
            },
          }),
        },
      };
    case 'copilot':
      return { args: [`--allow-tool=shell(${command})`], env: {} };
    case 'codex':
    case 'cursor':
      return { args: [], env: {} };
  }
}
