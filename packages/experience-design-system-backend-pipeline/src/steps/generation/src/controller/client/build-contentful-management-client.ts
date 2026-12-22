import { createClient, type PlainClientAPI } from 'contentful-management';
import { toConfiguredHost } from '../../../../apply/src/helpers/host-utils.js';

export interface BuildContentfulManagementClientRequest {
  cmaToken: string;
  host?: string;
}

const PLAIN_HTTP = /^http:\/\//i;

function hostOptions(host: string | undefined): { host?: string; insecure?: true } {
  const configured = toConfiguredHost(host);
  if (!configured) return {};
  return PLAIN_HTTP.test(configured)
    ? { host: configured.replace(PLAIN_HTTP, ''), insecure: true }
    : { host: configured };
}

/** Factory for the Contentful Management API `PlainClientAPI`. */
export function buildContentfulManagementClient(request: BuildContentfulManagementClientRequest): PlainClientAPI {
  return createClient({ accessToken: request.cmaToken, ...hostOptions(request.host) }, { type: 'plain' });
}
