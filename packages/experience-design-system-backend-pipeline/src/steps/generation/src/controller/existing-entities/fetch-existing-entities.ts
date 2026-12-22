import { buildContentfulManagementClient } from '../client/build-contentful-management-client.js';
import {
  ExistingEntitiesRequestError,
  fetchExistingContentfulEntitiesFromContentful,
  type ExistingEntitiesRequest,
} from '../../helpers/existing-entities/fetch-from-contentful.js';
import {
  describeExistingEntitiesFailure,
  type ExistingEntitiesFailureDetails,
} from '../../helpers/existing-entities/describe-fetch-failure.js';
import type { FetchedContentfulEntities } from '../../types/existing-entities.js';

export interface FetchExistingEntitiesRequest {
  cmaToken: string;
  host?: string;
  spaceId: string;
  environmentId: string;
}

export interface FetchExistingEntitiesSuccess {
  ok: true;
  durationMs: number;
  entities: FetchedContentfulEntities;
}

export type ExistingEntitiesFetchStage = 'client' | ExistingEntitiesRequest | 'store';

export interface FetchExistingEntitiesFailure extends ExistingEntitiesFailureDetails {
  ok: false;
  durationMs: number;
  stage: ExistingEntitiesFetchStage;
  error: string;
}

export type FetchExistingEntitiesResult = FetchExistingEntitiesSuccess | FetchExistingEntitiesFailure;

export async function fetchExistingContentfulEntities(
  request: FetchExistingEntitiesRequest,
): Promise<FetchExistingEntitiesResult> {
  const t0 = Date.now();
  try {
    const client = buildContentfulManagementClient({
      cmaToken: request.cmaToken,
      ...(request.host ? { host: request.host } : {}),
    });
    const entities = await fetchExistingContentfulEntitiesFromContentful(client, {
      spaceId: request.spaceId,
      environmentId: request.environmentId,
    });
    return { ok: true, durationMs: Date.now() - t0, entities };
  } catch (error) {
    const failure = error instanceof ExistingEntitiesRequestError ? error.failure : error;
    const details = describeExistingEntitiesFailure(failure);
    const apiSummary =
      details.status !== undefined
        ? [`${details.status} ${details.statusText ?? ''}`.trim(), details.apiMessage].filter(Boolean).join(': ')
        : undefined;
    return {
      ok: false,
      durationMs: Date.now() - t0,
      stage: error instanceof ExistingEntitiesRequestError ? error.request : 'client',
      error: apiSummary ?? (failure instanceof Error ? failure.message : String(failure)),
      ...details,
    };
  }
}
