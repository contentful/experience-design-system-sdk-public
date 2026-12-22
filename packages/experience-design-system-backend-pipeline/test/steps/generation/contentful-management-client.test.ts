import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildContentfulManagementClient } from '../../../src/steps/generation/src/controller/client/build-contentful-management-client.js';

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function listen(): Promise<{ host: string; requests: string[] }> {
  const requests: string[] = [];
  server = createServer((request, response) => {
    requests.push(`${request.method} ${new URL(request.url ?? '/', 'http://127.0.0.1').pathname}`);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ items: [], pages: {} }));
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

describe('the Contentful Management client', () => {
  it('sends requests to a plain http host with its port', async () => {
    const local = await listen();
    const client = buildContentfulManagementClient({ cmaToken: 'token', host: `http://${local.host}` });

    await client.component.getMany({ spaceId: 'space1', environmentId: 'master', query: {} as never });

    expect(local.requests).toEqual(['GET /spaces/space1/environments/master/components']);
  });
});
