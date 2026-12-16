export interface ExistingEntitiesFailureDetails {
  status?: number;
  statusText?: string;
  errorName?: string;
  apiMessage?: string;
  requestId?: string;
  method?: string;
  path?: string;
  code?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

function parseApiError(message: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(message);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function requestPath(url: unknown): string | undefined {
  const value = text(url);
  return value && new URL(value, 'https://placeholder.invalid').pathname;
}

export function describeExistingEntitiesFailure(error: unknown): ExistingEntitiesFailureDetails {
  if (!(error instanceof Error)) return {};
  const code = text((error as { code?: unknown }).code);
  const api = parseApiError(error.message);
  if (!api) return code ? { code } : {};
  const request = isRecord(api.request) ? api.request : {};
  const details: ExistingEntitiesFailureDetails = {
    ...(typeof api.status === 'number' ? { status: api.status } : {}),
    ...(text(api.statusText) ? { statusText: text(api.statusText) } : {}),
    ...(text(error.name) && error.name !== 'Error' ? { errorName: error.name } : {}),
    ...(text(api.message) ? { apiMessage: text(api.message) } : {}),
    ...(text(api.requestId) ? { requestId: text(api.requestId) } : {}),
    ...(text(request.method) ? { method: text(request.method)!.toUpperCase() } : {}),
    ...(requestPath(request.url) ? { path: requestPath(request.url) } : {}),
    ...(code ? { code } : {}),
  };
  return details;
}
