import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverSourceEvidence } from '../../../../../src/steps/extraction/source-evidence/discovery.js';
import { captureSourceEvidence } from '../../../../../src/steps/extraction/source-evidence/capture.js';

const roots: string[] = [];
function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'capture-profile-')));
  roots.push(root);
  const sourcePath = join(root, 'View.ts');
  writeFileSync(sourcePath, 'export const View = "text🙂\u0000\ud800";');
  const profiles = realpathSync.native(mkdtempSync(join(tmpdir(), 'capture-spans-')));
  roots.push(profiles);
  vi.stubEnv('EDS_IMPORT_PROFILE_DIR', profiles);
  return { root, sourcePath, profiles };
}
function events(directory: string): Array<Record<string, unknown>> {
  return readdirSync(directory)
    .filter((file) => file.endsWith('.jsonl'))
    .flatMap((file) =>
      readFileSync(join(directory, file), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('source discovery and capture profiling', () => {
  it('records closed path-free spans while preserving the complete native capture digest', async () => {
    const { root, sourcePath, profiles } = fixture();
    const inventory = discoverSourceEvidence({ projectRoot: root, filePaths: [sourcePath] });
    const capture = await captureSourceEvidence({ projectRoot: root, filePaths: [sourcePath], inventory });
    const { digest, ...payload } = capture;
    expect(digest).toBe(createHash('sha256').update(JSON.stringify(payload)).digest('hex'));
    const records = events(profiles);
    for (const name of ['source.discovery', 'source.capture']) {
      expect(records.filter((event) => event.name === name && event.type === 'span-start')).toHaveLength(1);
      expect(records.filter((event) => event.name === name && event.type === 'span-end')).toEqual([
        expect.objectContaining({
          status: 'success',
          attributes: expect.objectContaining({ workerRole: 'extraction', fileCount: 1 }),
        }),
      ]);
    }
    for (const event of records) expect(JSON.stringify(event.attributes)).not.toContain(root);
  });

  it('closes cancellation spans and preserves abort errors', async () => {
    const { root, sourcePath, profiles } = fixture();
    const controller = new AbortController();
    controller.abort();
    const request = { projectRoot: root, filePaths: [sourcePath], signal: controller.signal };
    expect(() => discoverSourceEvidence(request)).toThrow('Source discovery aborted');
    await expect(captureSourceEvidence(request)).rejects.toMatchObject({ name: 'AbortError' });
    expect(events(profiles).filter((event) => event.type === 'span-end')).toEqual([
      expect.objectContaining({ name: 'source.discovery', status: 'cancelled' }),
      expect.objectContaining({ name: 'source.discovery', status: 'cancelled' }),
      expect.objectContaining({ name: 'source.capture', status: 'cancelled' }),
    ]);
  });
});
