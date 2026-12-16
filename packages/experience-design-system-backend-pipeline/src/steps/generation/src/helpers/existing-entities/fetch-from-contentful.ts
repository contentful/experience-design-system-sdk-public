import { fetchAll, type PlainClientAPI } from 'contentful-management';
import type { ExistingContentfulEntities } from '../../types/existing-entities.js';

export interface FetchExistingEntitiesParams {
  spaceId: string;
  environmentId: string;
}

export type ExistingEntitiesRequest = 'components' | 'design tokens';

export class ExistingEntitiesRequestError extends Error {
  constructor(
    readonly request: ExistingEntitiesRequest,
    readonly failure: unknown,
  ) {
    super(failure instanceof Error ? failure.message : String(failure));
    this.name = 'ExistingEntitiesRequestError';
  }
}

async function fetchEach<T>(request: ExistingEntitiesRequest, fetch: () => Promise<T>): Promise<T> {
  try {
    return await fetch();
  } catch (error) {
    throw new ExistingEntitiesRequestError(request, error);
  }
}

/** Pulls every Component + DesignToken from a space/env using cursor pagination. */
export async function fetchExistingContentfulEntitiesFromContentful(
  client: PlainClientAPI,
  params: FetchExistingEntitiesParams,
): Promise<ExistingContentfulEntities> {
  const componentScope = {
    spaceId: params.spaceId,
    environmentId: params.environmentId,
    query: { cursor: true, limit: 1000 } as unknown as Parameters<PlainClientAPI['component']['getMany']>[0]['query'],
  };
  const tokenScope = {
    spaceId: params.spaceId,
    environmentId: params.environmentId,
    query: { cursor: true, limit: 1000 } as unknown as Parameters<PlainClientAPI['designToken']['getMany']>[0]['query'],
  };
  const components = await fetchEach('components', () => fetchAll(client.component.getMany, componentScope));
  const tokens = await fetchEach('design tokens', () => fetchAll(client.designToken.getMany, tokenScope));
  return { components, tokens };
}
