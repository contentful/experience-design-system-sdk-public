import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../agents/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../agents/index.js')>()),
  createLocalCliAgentInvoker: () => ({
    invoke: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false }),
  }),
}));

import { generateCdfComponents } from '../../src/controller/generate-cdf-components-endpoint.js';

const emptyEntry = { $type: 'component' as const, $properties: {} };

describe('generateCdfComponents validation', () => {
  it('returns empty result immediately when components array is empty', async () => {
    const result = await generateCdfComponents({ components: [] });
    expect(result).toEqual({ components: [], warnings: [], failures: [] });
  });

  it('throws for an unknown agent name', async () => {
    await expect(
      generateCdfComponents({ components: [{ name: 'Button' } as never], agent: 'not-a-real-agent' }),
    ).rejects.toThrow('Unknown agent: "not-a-real-agent"');
  });

  it('passes validation and delegates to service with valid agent', async () => {
    const result = await generateCdfComponents({
      components: [{ name: 'Button', props: [], slots: [], framework: 'react' } as never],
      agent: 'claude',
    });
    expect(result).toMatchObject({ components: [emptyEntry], warnings: [], failures: [] });
  });

  it('uses claude as default when agent is omitted', async () => {
    const result = await generateCdfComponents({
      components: [{ name: 'Card', props: [], slots: [], framework: 'react' } as never],
    });
    expect(result).toMatchObject({ components: [emptyEntry], warnings: [], failures: [] });
  });
});
