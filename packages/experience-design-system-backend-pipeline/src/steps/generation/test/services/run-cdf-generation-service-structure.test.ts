import { describe, expect, it, vi } from 'vitest';
import { runCdfGenerationService } from '../../src/services/run-cdf-generation-service.js';

const agentOutput = vi.hoisted(() => ({ stdout: '' }));
vi.mock('../../../../agents/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../agents/index.js')>()),
  buildPrompt: async () => 'Generate PromoCard',
  createLocalCliAgentInvoker: () => ({
    invoke: async () => ({ exitCode: 0, stdout: agentOutput.stdout, stderr: '', timedOut: false }),
    checkAuth: async () => 'ok',
  }),
}));

const fields = { url: { $type: 'string', $required: true }, alt: { $type: 'string', $required: true } };
const items = { $type: 'record', $fields: { label: { $type: 'string', $required: true } } };

describe('runCdfGenerationService structured props', () => {
  it('keeps record fields and array items from the classification', async () => {
    agentOutput.stdout = [
      { tool: 'classify_prop', prop: 'image', cdf_type: 'record', cdf_category: 'content', fields, reason: 'r' },
      { tool: 'classify_prop', prop: 'links', cdf_type: 'array', cdf_category: 'content', items, reason: 'r' },
    ]
      .map((call) => JSON.stringify(call))
      .join('\n');

    const result = await runCdfGenerationService({
      agent: 'claude',
      components: [
        {
          name: 'PromoCard',
          source: 'src/PromoCard.tsx',
          framework: 'react',
          props: [
            { name: 'image', type: '{ url: string; alt: string; }', required: false },
            { name: 'links', type: '{ label: string; }[]', required: false },
          ],
          slots: [],
        },
      ],
    });

    expect(result.components[0]!.$properties).toEqual({
      image: { $type: 'record', $category: 'content', $fields: fields },
      links: { $type: 'array', $category: 'content', $items: items },
    });
  });
});
