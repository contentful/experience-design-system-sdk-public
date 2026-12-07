import { mkdtempSync, mkdirSync, realpathSync, readdirSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { discoverImportSource, resolveImportDiscovery, releaseImportDiscovery } from '../src/import-discovery/run.js';
import type { ImportDiscoveryHandle } from '../src/import-discovery/types.js';
import { DatabaseSync } from 'node:sqlite';
import { discoveryCatalogueDirectory } from '../src/import-discovery/store.js';
import { runSourceAnalysis } from '../src/source-analysis/run.js';

const roots: string[] = [];
const handles: ImportDiscoveryHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map(releaseImportDiscovery));
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'isolated-discovery-test-'));
  roots.push(root);
  mkdirSync(join(root, 'examples'));
  writeFileSync(join(root, 'Surface.tsx'), 'export const Surface=()=> <section/>;');
  writeFileSync(join(root, 'Surface.test.tsx'), 'export const Test=()=> <Surface/>;');
  writeFileSync(join(root, 'examples', 'Caller.tsx'), 'export const Example=()=> <Surface/>;');
  return root;
}
async function discover(root: string): Promise<ImportDiscoveryHandle> {
  const scan = await discoverImportSource({ projectRoot: root });
  expect(scan.ok).toBe(true);
  if (!scan.ok) throw new Error('Fixture discovery failed.');
  handles.push(scan.discoveryHandle);
  expect(scan).not.toHaveProperty('filePaths');
  expect(scan).not.toHaveProperty('sourceInventory');
  expect(JSON.stringify(scan).length).toBeLessThan(2048);
  return scan.discoveryHandle;
}

it('returns compact summaries and redeems original selected and broader evidence paths', async () => {
  const root = fixture();
  const handle = await discover(root);
  const paths = await resolveImportDiscovery({ handle, projectRoot: root });
  expect(paths.filePaths).toContain(join(root, 'Surface.tsx'));
  expect(paths.filePaths).not.toContain(join(root, 'Surface.test.tsx'));
  expect(paths.evidenceFilePaths).toContain(join(realpathSync(root), 'Surface.test.tsx'));
  expect(paths.evidenceFilePaths).toContain(join(realpathSync(root), 'examples', 'Caller.tsx'));
});

it('preserves a defined inaccessible-directory outcome', async () => {
  const root = fixture();
  await expect(discoverImportSource({ projectRoot: join(root, 'absent') })).resolves.toEqual({
    ok: false,
    failure: 'not-found',
  });
});

it('rejects foreign roots, forged identity, and released handles', async () => {
  const root = fixture();
  const handle = await discover(root);
  await expect(resolveImportDiscovery({ handle, projectRoot: fixture() })).rejects.toThrow('project');
  await expect(
    resolveImportDiscovery({ handle: { ...handle, sha256: '0'.repeat(64) }, projectRoot: root }),
  ).rejects.toThrow('identity');
  await releaseImportDiscovery(handle);
  await expect(resolveImportDiscovery({ handle, projectRoot: root })).rejects.toThrow('unavailable');
});

it('rejects an oversized malformed handle before opening a catalogue', async () => {
  await expect(
    resolveImportDiscovery({
      handle: { version: 1, discoveryId: '../'.repeat(10000), sha256: '0'.repeat(64), fileCount: 1 },
      projectRoot: '/example',
    }),
  ).rejects.toThrow('Invalid discovery handle');
});

it('joins a cancelled discovery before rejecting', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(discoverImportSource({ projectRoot: fixture() }, { signal: controller.signal })).rejects.toMatchObject({
    name: 'AbortError',
  });
});

it('rejects forged release without deleting the issued catalogue', async () => {
  const root = fixture();
  const handle = await discover(root);
  await expect(releaseImportDiscovery({ ...handle, sha256: '0'.repeat(64) })).rejects.toThrow('identity');
  await expect(resolveImportDiscovery({ handle, projectRoot: root })).resolves.toHaveProperty('filePaths');
});

it('rejects changed ordered catalogue content', async () => {
  const root = fixture();
  const handle = await discover(root);
  const db = new DatabaseSync(join(discoveryCatalogueDirectory(handle.discoveryId), 'inventory.sqlite'));
  db.prepare("UPDATE records SET value=? WHERE kind='selected'").run(JSON.stringify('/example/forged.tsx'));
  db.close();
  await expect(resolveImportDiscovery({ handle, projectRoot: root })).rejects.toThrow('identity');
});

it('retains exact source text, roles, metadata, omissions and declared bounds on disk', async () => {
  const root = fixture();
  writeFileSync(join(root, 'package.json'), '{"name":"example","version":"1.0.0","scripts":{"test":"example"}}');
  writeFileSync(join(root, 'binary.txt'), '\u0000unsupported');
  const handle = await discover(root);
  const db = new DatabaseSync(join(discoveryCatalogueDirectory(handle.discoveryId), 'inventory.sqlite'), {
    readOnly: true,
  });
  try {
    const read = (kind: string) =>
      db
        .prepare('SELECT value FROM records WHERE kind=? ORDER BY seq')
        .all(kind)
        .map((row) => JSON.parse(row.value as string));
    expect(read('files')).toContainEqual(
      expect.objectContaining({
        canonicalPath: join(realpathSync(root), 'Surface.test.tsx'),
        text: 'export const Test=()=> <Surface/>;',
        roles: ['context', 'test'],
      }),
    );
    expect(read('packages')).toContainEqual(
      expect.objectContaining({ name: 'example', scripts: { test: 'example' }, version: '1.0.0' }),
    );
    expect(read('omissions')).toContainEqual(expect.objectContaining({ reason: 'unsupported-binary-content' }));
    expect(read('inventory')[0]).toMatchObject({
      schemaVersion: 1,
      coverage: 'partial',
      bounds: { limits: { maxTotalBytes: 8 * 1024 * 1024 } },
    });
  } finally {
    db.close();
  }
});

it('joins in-flight child cancellation and removes its discovery directory before settling', async () => {
  const root = fixture();
  const before = new Set(readdirSync(tmpdir()).filter((path) => path.startsWith('eds-import-discovery-')));
  const directories: string[] = [];
  const controller = new AbortController();
  await expect(
    discoverImportSource(
      { projectRoot: root },
      {
        signal: controller.signal,
        onActivity: () => {
          directories.push(
            ...readdirSync(tmpdir()).filter((path) => path.startsWith('eds-import-discovery-') && !before.has(path)),
          );
          controller.abort();
        },
      },
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(directories.length).toBeGreaterThan(0);
  expect(directories.every((directory) => !existsSync(join(tmpdir(), directory)))).toBe(true);
});

it('supports the shared source-analysis dispatcher for admitted handles', async () => {
  const root = fixture();
  const handle = await discover(root);
  const input = { handle, projectRoot: root };
  await expect(runSourceAnalysis('resolveImportDiscovery', input)).resolves.toEqual(
    await resolveImportDiscovery(input),
  );
});

it('joins active redemption before release', async () => {
  const root = fixture();
  const handle = await discover(root);
  const read = resolveImportDiscovery({ handle, projectRoot: root });
  const released = releaseImportDiscovery(handle);
  await expect(read).resolves.toHaveProperty('filePaths');
  await released;
  expect(existsSync(discoveryCatalogueDirectory(handle.discoveryId))).toBe(false);
});
