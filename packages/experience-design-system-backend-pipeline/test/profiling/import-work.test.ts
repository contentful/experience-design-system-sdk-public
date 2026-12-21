import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { currentImportWorkTiming, profileImportWork } from '../../src/profiling/work-timing.js';

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function ends(directory: string) {
  return readdirSync(directory)
    .filter((name) => name.startsWith('spans.'))
    .flatMap((name) => readFileSync(join(directory, name), 'utf8').trim().split('\n'))
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === 'span-end' || event.type === 'span-error');
}

it('records counted work on the span and keeps the failure status', () => {
  const directory = mkdtempSync(join(tmpdir(), 'import-work-'));
  directories.push(directory);
  vi.stubEnv('EDS_IMPORT_PROFILE_DIR', directory);
  expect(
    profileImportWork('example.work', () => {
      currentImportWorkTiming()?.count('lookupCount', 3);
      return 'done';
    }),
  ).toBe('done');
  expect(() =>
    profileImportWork('example.failure', () => {
      throw new Error('Example failure');
    }),
  ).toThrow('Example failure');
  const [success, failure] = ends(directory);
  expect(success).toMatchObject({ name: 'example.work', status: 'success', work: { lookupCount: 3 } });
  expect(failure).toMatchObject({ name: 'example.failure', status: 'error' });
});
