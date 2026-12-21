import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExperimentalScreen } from '../../../src/tui/settings/experimental/screen.js';

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '');

describe('ExperimentalScreen', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'eds-home-'));
    process.env['EDS_HOME'] = home;
    await writeFile(join(home, 'config.json'), JSON.stringify({ debugMode: { enabled: false } }));
  });

  afterEach(async () => {
    cleanup();
    delete process.env['EDS_HOME'];
    await rm(home, { recursive: true, force: true });
  });

  const readConfig = async (): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as Record<string, unknown>;

  const open = async (onDone = vi.fn()) => {
    const view = render(<ExperimentalScreen onDone={onDone} />);
    const frame = (): string => stripAnsi(view.lastFrame() ?? '');
    await vi.waitFor(() => expect(frame()).toContain('Quick resume:'));
    return { view, frame };
  };

  it('starts off, explains the toggle, and saves it on Enter', async () => {
    const { view, frame } = await open();
    expect(frame()).toContain('Settings › Experimental');
    expect(frame()).toMatch(/Quick resume:\s+Off/);
    expect(frame()).toContain('Reuse agent replies from earlier runs of this project. Experimental.');

    view.stdin.write('\r');
    await vi.waitFor(() => expect(frame()).toContain('Saved: quick resume is on'));
    expect(frame()).toMatch(/Quick resume:\s+On/);
    expect(await readConfig()).toEqual({ debugMode: { enabled: false }, experimental: { quickResume: true } });

    view.stdin.write(' ');
    await vi.waitFor(() => expect(frame()).toContain('Saved: quick resume is off'));
    expect((await readConfig())['experimental']).toEqual({ quickResume: false });
  });

  it('goes back on q', async () => {
    const onDone = vi.fn();
    const { view } = await open(onDone);
    view.stdin.write('q');
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  });
});
