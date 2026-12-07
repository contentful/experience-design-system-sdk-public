import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { discoverImportSource, releaseImportDiscovery } from '../src/import-discovery/run.js';
import type { ImportDiscoveryHandle } from '../src/import-discovery/types.js';

const extraction = vi.hoisted(() => vi.fn());
vi.mock('../src/orchestrators/run-extract-and-compose-session/helpers/extract-session-components.js', () => ({
  extractSessionComponents: extraction,
}));
import { runExtractAndComposeSession } from '../src/orchestrators/run-extract-and-compose-session/run-extract-and-compose-session.js';

let root: string;
let handle: ImportDiscoveryHandle | undefined;
const originalDbPath = process.env.EDS_PIPELINE_DB_PATH;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'discovery-extraction-'));
  process.env.EDS_PIPELINE_DB_PATH = join(root, 'isolated.sqlite');
  writeFileSync(join(root, 'Surface.tsx'), 'export const Surface=()=> <section/>;');
  writeFileSync(join(root, 'Surface.test.tsx'), 'export const Test=()=> <Surface/>;');
  extraction.mockReset().mockRejectedValue(new Error('Stopped at extraction boundary.'));
});
afterEach(async () => {
  if (handle) await releaseImportDiscovery(handle);
  handle = undefined;
  if (originalDbPath === undefined) delete process.env.EDS_PIPELINE_DB_PATH;
  else process.env.EDS_PIPELINE_DB_PATH = originalDbPath;
  rmSync(root, { recursive: true, force: true });
});
async function discovery(): Promise<ImportDiscoveryHandle> {
  const result = await discoverImportSource({ projectRoot: root });
  if (!result.ok) throw new Error('Fixture discovery failed.');
  return (handle = result.discoveryHandle);
}
const request = () => ({ projectPath: root, outDir: join(root, 'output'), promptOverrides: [], noCache: true });

it('redeems compact discovery only in the backend and preserves exact evidence path coverage', async () => {
  await expect(runExtractAndComposeSession({ ...request(), discoveryHandle: await discovery() })).rejects.toThrow(
    'Stopped at extraction boundary',
  );
  expect(extraction).toHaveBeenCalledWith(
    expect.objectContaining({
      sourceFiles: [join(root, 'Surface.tsx')],
      evidenceFilePaths: [join(realpathSync(root), 'Surface.test.tsx'), join(realpathSync(root), 'Surface.tsx')],
    }),
  );
});

it('retains explicit evidence overrides and legacy path inputs', async () => {
  await expect(
    runExtractAndComposeSession({
      ...request(),
      filePaths: ['/example/legacy.tsx'],
      evidenceFilePaths: ['/example/context.ts'],
    }),
  ).rejects.toThrow('Stopped at extraction boundary');
  expect(extraction).toHaveBeenCalledWith(
    expect.objectContaining({ sourceFiles: ['/example/legacy.tsx'], evidenceFilePaths: ['/example/context.ts'] }),
  );
  extraction.mockClear();
  await expect(
    runExtractAndComposeSession({
      ...request(),
      discoveryHandle: await discovery(),
      evidenceFilePaths: ['/example/explicit.ts'],
    }),
  ).rejects.toThrow('Stopped at extraction boundary');
  expect(extraction).toHaveBeenCalledWith(expect.objectContaining({ evidenceFilePaths: ['/example/explicit.ts'] }));
});

it('preserves the empty legacy resume shape and does not fabricate selected files', async () => {
  await expect(runExtractAndComposeSession({ ...request(), filePaths: [] })).rejects.toThrow(
    'Stopped at extraction boundary',
  );
  expect(extraction).toHaveBeenCalledWith(expect.objectContaining({ sourceFiles: [], evidenceFilePaths: undefined }));
});

it('rejects changed handles before invoking extraction', async () => {
  const issued = await discovery();
  await expect(
    runExtractAndComposeSession({ ...request(), discoveryHandle: { ...issued, fileCount: issued.fileCount + 1 } }),
  ).rejects.toThrow('identity');
  expect(extraction).not.toHaveBeenCalled();
});
