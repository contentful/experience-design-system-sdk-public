import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchExistingContentfulEntities } from '../../../src/steps/generation/src/controller/existing-entities/fetch-existing-entities.js';

const client = vi.hoisted(() => ({
  component: { getMany: vi.fn() },
  designToken: { getMany: vi.fn() },
}));

vi.mock('../../../src/steps/generation/src/controller/client/build-contentful-management-client.js', () => ({
  buildContentfulManagementClient: () => client,
}));

vi.mock('contentful-management', () => ({
  fetchAll: async (getMany: (params: unknown) => Promise<{ items: unknown[] }>, params: unknown) =>
    (await getMany(params)).items,
}));

function contentfulApiError(name: string, data: Record<string, unknown>): Error {
  const error = new Error(JSON.stringify(data, null, '  '));
  error.name = name;
  return error;
}

describe('fetching the existing entities', () => {
  const request = () => ({ cmaToken: 'CFPAT-token', spaceId: 'space1', environmentId: 'master' });

  beforeEach(() => {
    client.component.getMany.mockReset().mockResolvedValue({ items: [{ sys: { id: 'c1' } }] });
    client.designToken.getMany.mockReset().mockResolvedValue({ items: [{ sys: { id: 't1' } }] });
  });

  it('returns the components and design tokens when both requests succeed', async () => {
    const result = await fetchExistingContentfulEntities(request());

    expect(result).toMatchObject({
      ok: true,
      entities: { components: [{ sys: { id: 'c1' } }], tokens: [{ sys: { id: 't1' } }] },
    });
  });

  it('says which request the API rejected, with its status, reason and request id', async () => {
    client.designToken.getMany.mockRejectedValue(
      contentfulApiError('NotFound', {
        status: 404,
        statusText: 'Not Found',
        message: 'The resource could not be found.',
        details: { type: 'DesignToken' },
        request: {
          url: '/spaces/space1/environments/master/design_tokens?cursor=true&limit=1000',
          headers: { Authorization: 'Bearer ...oken' },
          method: 'get',
        },
        requestId: 'req-123',
      }),
    );

    const result = await fetchExistingContentfulEntities(request());

    expect(result).toMatchObject({
      ok: false,
      stage: 'design tokens',
      status: 404,
      statusText: 'Not Found',
      errorName: 'NotFound',
      apiMessage: 'The resource could not be found.',
      requestId: 'req-123',
      method: 'GET',
      path: '/spaces/space1/environments/master/design_tokens',
    });
    expect(JSON.stringify(result)).not.toContain('Bearer');
  });

  it('says which request failed and its network error code when no response came back', async () => {
    client.component.getMany.mockRejectedValue(
      Object.assign(new Error('getaddrinfo ENOTFOUND api.example.com'), { code: 'ENOTFOUND' }),
    );

    const result = await fetchExistingContentfulEntities(request());

    expect(result).toMatchObject({ ok: false, stage: 'components', code: 'ENOTFOUND' });
    expect(result).not.toHaveProperty('status');
    expect(client.designToken.getMany).not.toHaveBeenCalled();
  });
});
