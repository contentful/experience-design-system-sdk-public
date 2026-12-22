import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSourceFingerprint } from '../../src/runs/services/build-source-fingerprint.js';
import { getOrCreateSession, openPipelineDb, storeRawComponents } from '../../src/session/repositories/db.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('buildSourceFingerprint', () => {
  it('fingerprints each component file from its source path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'source-fingerprint-'));
    dirs.push(dir);
    const tag = join(dir, 'Tag.svelte');
    writeFileSync(tag, '<span />');
    const db = openPipelineDb(':memory:');
    const { sessionId } = getOrCreateSession(db, undefined, undefined, { command: 'analyze extract' });
    storeRawComponents(db, sessionId, [
      { name: 'Tag', source: tag, framework: 'svelte', props: [], slots: [] },
      { name: 'Gone', source: join(dir, 'Gone.tsx'), framework: 'react', props: [], slots: [] },
    ]);

    const fingerprint = await buildSourceFingerprint({ db, extractSessionId: sessionId });

    expect(Object.keys(fingerprint.files)).toEqual([tag]);
    expect(fingerprint.files[tag]!.componentName).toBe('Tag');
    db.close();
  });
});
