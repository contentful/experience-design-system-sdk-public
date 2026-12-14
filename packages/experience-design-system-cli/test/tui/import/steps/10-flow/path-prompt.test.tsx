import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PathPrompt } from '../../../../../src/tui/import/steps/10-flow/screens/PathPrompt.js';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '');

const CLEAR = '\x04';
const ENTER = '\r';

describe('PathPrompt', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'path-prompt-'));
  });

  afterEach(() => {
    cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  const open = (defaultPath: string) => {
    const onSubmit = vi.fn();
    const view = render(<PathPrompt defaultPath={defaultPath} onSubmit={onSubmit} onCancel={vi.fn()} />);
    const press = async (data: string): Promise<void> => {
      view.stdin.write(data);
      await tick();
    };
    return { onSubmit, press, frame: () => stripAnsi(view.lastFrame() ?? '') };
  };

  it('submits the saved path when Enter is pressed straight away', async () => {
    const { onSubmit, press } = open(join(dir, 'out'));
    await tick();

    await press(ENTER);

    expect(onSubmit).toHaveBeenCalledWith(join(dir, 'out'));
  });

  it('shows an empty field after Ctrl+D and does not submit it', async () => {
    const { onSubmit, press, frame } = open(join(dir, 'out'));
    await tick();

    await press(CLEAR);
    expect(frame()).not.toContain(join(dir, 'out'));
    await press(ENTER);

    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('drops a carriage return pasted with the path instead of saving to a folder named with it', async () => {
    const { onSubmit, press, frame } = open(join(dir, 'out'));
    await tick();

    await press(CLEAR);
    await press(`${join(dir, 'pasted')}\r\n`);
    expect(frame()).not.toContain('\r');
    await press(ENTER);

    expect(onSubmit).toHaveBeenCalledWith(join(dir, 'pasted'));
  });

  it('never prints a control character from the saved path', async () => {
    const { onSubmit, press, frame } = open(`${join(dir, 'theme.css')}\r/.contentful`);
    await tick();

    expect(frame()).not.toContain('\r');
    expect(frame().replace(/[\s█]+/g, '')).toContain(`${join(dir, 'theme.css')}/.contentful`);
    await press(ENTER);

    expect(onSubmit).toHaveBeenCalledWith(join(dir, 'theme.css', '.contentful'));
  });
});
