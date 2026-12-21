import type { PlainClientAPI } from 'contentful-management';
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

interface CursorPage<T> {
  items: T[];
  total?: number;
  pages?: { next?: string };
}

function pageNextOf(next: string): string {
  if (!next.includes('pageNext=')) return next;
  const pageNext = new URLSearchParams(next.slice(next.indexOf('?') + 1)).get('pageNext');
  if (!pageNext) throw new Error('The API returned a next page link with an empty page cursor.');
  return pageNext;
}

async function fetchByCursor<T>(
  getMany: (params: FetchExistingEntitiesParams & { query: never }) => Promise<CursorPage<T>>,
  params: FetchExistingEntitiesParams,
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let pageNext: string | undefined;
  do {
    const query = { cursor: true, limit: 1000, ...(pageNext ? { pageNext } : {}) } as never;
    const page = await getMany({ spaceId: params.spaceId, environmentId: params.environmentId, query });
    items.push(...page.items);
    const next = page.pages?.next ? pageNextOf(page.pages.next) : undefined;
    if (next !== undefined && seen.has(next)) throw new Error('The API returned the same page cursor twice.');
    if (next === undefined && page.total !== undefined && page.total > items.length) {
      throw new Error('The API reported more items than it returned and gave no next page.');
    }
    if (next !== undefined) seen.add(next);
    pageNext = next;
  } while (pageNext);
  return items;
}

/** Pulls every Component + DesignToken from a space/env using cursor pagination. */
export async function fetchExistingContentfulEntitiesFromContentful(
  client: PlainClientAPI,
  params: FetchExistingEntitiesParams,
): Promise<ExistingContentfulEntities> {
  const components = await fetchEach('components', () => fetchByCursor(client.component.getMany, params));
  const tokens = await fetchEach('design tokens', () => fetchByCursor(client.designToken.getMany, params));
  return { components, tokens };
}
