import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { compileCacheDirectory, configRoot } from '../../src/config/index.js';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const usePlatform = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value });
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
});
const suffix = join('contentful-experience-design-system', 'node-compile-cache');

it.each([
  ['darwin', {}, join(homedir(), 'Library', 'Caches', suffix)],
  ['linux', { XDG_CACHE_HOME: '/cache-home' }, join('/cache-home', suffix)],
  ['linux', { XDG_CACHE_HOME: '' }, join(homedir(), '.cache', suffix)],
  ['win32', { LOCALAPPDATA: 'C:\\Local' }, join('C:\\Local', suffix)],
  ['win32', { LOCALAPPDATA: '' }, join(homedir(), 'AppData', 'Local', suffix)],
] as const)('places the compile cache under the %s user cache', (value, environment, expected) => {
  for (const [key, entry] of Object.entries(environment)) vi.stubEnv(key, entry);
  usePlatform(value);
  expect(compileCacheDirectory()).toBe(expected);
});

it('keeps the compile cache outside the configured home', () => {
  vi.stubEnv('EDS_HOME', join(homedir(), 'project-home'));
  expect(compileCacheDirectory().startsWith(configRoot())).toBe(false);
});
