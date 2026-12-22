import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { compileCacheDirectory, prepareCompileCacheDirectory } from '../../src/config/index.js';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: vi.fn(actual.homedir) };
});

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const usePlatform = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value });
const roots: string[] = [];
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), 'compile-cache-'));
  roots.push(root);
  return root;
};
const suffix = join('contentful-experience-design-system', 'node-compile-cache');

it.each([
  ['darwin', {}, join(homedir(), 'Library', 'Caches', suffix)],
  ['linux', { XDG_CACHE_HOME: '/cache-home' }, join('/cache-home', suffix)],
  ['linux', { XDG_CACHE_HOME: '' }, join(homedir(), '.cache', suffix)],
  ['win32', { LOCALAPPDATA: 'C:\\Local' }, join('C:\\Local', suffix)],
  ['win32', { LOCALAPPDATA: '' }, join(homedir(), 'AppData', 'Local', suffix)],
] as const)('places the compile cache under the %s user cache', (value, environment, expected) => {
  vi.stubEnv('EDS_HOME', '');
  for (const [key, entry] of Object.entries(environment)) vi.stubEnv(key, entry);
  usePlatform(value);
  expect(compileCacheDirectory()).toBe(expected);
});

it('moves the compile cache with the configured home', () => {
  vi.stubEnv('EDS_HOME', join('/relocated', 'home'));
  expect(compileCacheDirectory()).toBe(join('/relocated', 'home', 'node-compile-cache'));
});

it('creates the compile cache readable only by the user', () => {
  const root = scratch();
  vi.stubEnv('EDS_HOME', root);
  const directory = prepareCompileCacheDirectory();
  expect(directory).toBe(join(root, 'node-compile-cache'));
  expect(statSync(directory!).mode & 0o777).toBe(0o700);
});

it('runs without a compile cache when the directory cannot be created', () => {
  const blocker = join(scratch(), 'file');
  writeFileSync(blocker, '');
  vi.stubEnv('EDS_HOME', join(blocker, 'home'));
  expect(prepareCompileCacheDirectory()).toBeUndefined();
});

it('runs without a compile cache when the home directory is unknown', () => {
  vi.stubEnv('EDS_HOME', '');
  usePlatform('darwin');
  vi.mocked(homedir).mockImplementationOnce(() => {
    throw new Error('no home');
  });
  expect(prepareCompileCacheDirectory()).toBeUndefined();
});
