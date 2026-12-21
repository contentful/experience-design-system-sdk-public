import type { PlainClientAPI } from 'contentful-management';
import { describe, expect, it, vi } from 'vitest';
import { fetchExistingContentfulEntitiesFromContentful } from '../../../src/steps/generation/src/helpers/existing-entities/fetch-from-contentful.js';

const params = { spaceId: 'space1', environmentId: 'master' };

describe('paging through the existing entities', () => {
  it('follows a bare cursor and a pageNext url until there is no next page', async () => {
    const tokens = vi
      .fn()
      .mockResolvedValueOnce({ items: [{ sys: { id: 't1' } }], pages: { next: 'Y3Vyc29yLTE=' } })
      .mockResolvedValueOnce({
        items: [{ sys: { id: 't2' } }],
        pages: { next: '/spaces/space1/environments/master/design_tokens?limit=1000&pageNext=Y3Vyc29yLTI%3D' },
      })
      .mockResolvedValueOnce({ items: [{ sys: { id: 't3' } }], pages: { prev: 'Y3Vyc29yLTI=' } });
    const components = vi.fn().mockResolvedValue({ items: [{ sys: { id: 'c1' } }], pages: {} });
    const client = {
      component: { getMany: components },
      designToken: { getMany: tokens },
    } as unknown as PlainClientAPI;

    const result = await fetchExistingContentfulEntitiesFromContentful(client, params);

    expect(result.components.map((c) => c.sys.id)).toEqual(['c1']);
    expect(components).toHaveBeenCalledOnce();
    expect(result.tokens.map((t) => t.sys.id)).toEqual(['t1', 't2', 't3']);
    expect(tokens.mock.calls.map(([call]) => call.query)).toEqual([
      { cursor: true, limit: 1000 },
      { cursor: true, limit: 1000, pageNext: 'Y3Vyc29yLTE=' },
      { cursor: true, limit: 1000, pageNext: 'Y3Vyc29yLTI=' },
    ]);
  });
});
