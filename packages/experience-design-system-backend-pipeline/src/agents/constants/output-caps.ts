import type { AgentName } from '../types/agent-name.js';

export const OUTPUT_CAP_ENV_BY_AGENT: Partial<Record<AgentName, Record<string, string>>> = {
  claude: {
    CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: '10000',
    BASH_MAX_OUTPUT_LENGTH: '10000',
    MAX_MCP_OUTPUT_TOKENS: '10000',
  },
};
