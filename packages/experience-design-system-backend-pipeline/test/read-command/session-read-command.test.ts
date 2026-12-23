import { describe, expect, it } from 'vitest';
import { readCommandGrant } from '../../src/agents/helpers/read-command-grant.js';
import { sessionReadCommand } from '../../src/source-evidence/indexed-evidence/read-command.js';

describe('sessionReadCommand', () => {
  it('joins node and the read script into a command the grant accepts', () => {
    const command = sessionReadCommand('/usr/bin/node', '/opt/cli/dist/tools/read.mjs');

    expect(command).toBe('/usr/bin/node /opt/cli/dist/tools/read.mjs');
    expect(() => readCommandGrant('claude', command)).not.toThrow();
  });

  it.each(['/my apps/read.mjs', 'C:\\cli\\read.mjs', 'C:/cli/read.mjs'])(
    'names a path the grant cannot express: %s',
    (script) => {
      expect(() => sessionReadCommand('/usr/bin/node', script)).toThrow(
        `Cannot grant the read command to agents: ${script}`,
      );
    },
  );
});
