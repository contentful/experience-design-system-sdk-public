import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readExperimentalSetting,
  writeExperimentalSetting,
} from '../../../src/tui/settings/experimental/experimental-store.js';

describe('experimental store', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'eds-home-'));
    process.env['EDS_HOME'] = home;
  });

  afterEach(async () => {
    delete process.env['EDS_HOME'];
    await rm(home, { recursive: true, force: true });
  });

  const seed = (settings: Record<string, unknown>): Promise<void> =>
    writeFile(join(home, 'config.json'), JSON.stringify(settings));

  const readConfig = async (): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as Record<string, unknown>;

  it('is off when there is no settings file', async () => {
    expect(await readExperimentalSetting()).toEqual({ quickResume: false });
  });

  it('is off when an old settings file has no experimental key', async () => {
    await seed({ spaceId: 's', debugMode: { enabled: true } });
    expect(await readExperimentalSetting()).toEqual({ quickResume: false });
  });

  it('is off when the saved value is not a boolean', async () => {
    await seed({ experimental: { quickResume: 'yes' } });
    expect(await readExperimentalSetting()).toEqual({ quickResume: false });
  });

  it('round-trips quick resume and keeps the other settings', async () => {
    await seed({ spaceId: 's', debugMode: { enabled: false }, experimental: { other: 1 } });

    await writeExperimentalSetting({ quickResume: true });
    expect(await readExperimentalSetting()).toEqual({ quickResume: true });
    expect(await readConfig()).toEqual({
      spaceId: 's',
      debugMode: { enabled: false },
      experimental: { other: 1, quickResume: true },
    });

    await writeExperimentalSetting({ quickResume: false });
    expect(await readExperimentalSetting()).toEqual({ quickResume: false });
  });
});
