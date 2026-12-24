import { createClient, type PlainClientAPI } from 'contentful-management';

export interface BuildContentfulManagementClientRequest {
  cmaToken: string;
  host?: string;
}

const HAS_SCHEME = /^[a-z][a-z\d+\-.]*:\/\//i;

function hostOptions(host: string | undefined): { host?: string; insecure?: true } {
  const configured = host?.trim().replace(/\/+$/, '');
  if (!configured) return {};
  let url: URL | undefined;
  try {
    url = new URL(HAS_SCHEME.test(configured) ? configured : `https://${configured}`);
  } catch {
    url = undefined;
  }
  const usable =
    url &&
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.pathname === '/' &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password;
  if (!url || !usable) throw new Error(`The API host "${configured}" is not a host name with an optional port.`);
  return url.protocol === 'http:' ? { host: url.host, insecure: true } : { host: url.host };
}

/** Factory for the Contentful Management API `PlainClientAPI`. */
export function buildContentfulManagementClient(request: BuildContentfulManagementClientRequest): PlainClientAPI {
  return createClient({ accessToken: request.cmaToken, ...hostOptions(request.host) }, { type: 'plain' });
}
