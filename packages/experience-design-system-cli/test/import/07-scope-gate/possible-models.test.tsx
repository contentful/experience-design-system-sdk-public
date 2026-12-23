import { temporaryEnvironment } from '../../../../../tools/test/temporary-environment.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collectFiles,
  runCompactExtractAndComposeSession,
} from '@contentful/experience-design-system-backend-pipeline';
import { loadScopeGate } from '../../../src/tui/import/steps/07-scope-gate/load.js';
import { ScopeGateScreen } from '../../../src/tui/import/steps/07-scope-gate/screen.js';

const CARD = `export function Card(props: {
  title: string;
  meta: { label: string; author: { name: string } };
  tags: Array<{ label: string }>;
}) {
  return <div title={props.title}>{props.meta.label}{props.meta.author.name}{props.tags.length}</div>;
}
`;

const BADGE = `export function Badge(props: { tone: { label: string; level: number } }) {
  return <span>{props.tone.label}{props.tone.level}</span>;
}
`;

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');
const paneRows = (frame: string, title: string) =>
  frame
    .slice(frame.indexOf(`│ ${title} `))
    .split('\n')
    .map((line) => line.replace(/^\s*│?\s?|\s*│\s*$/g, ''))
    .slice(1, 4);

describe('scope gate possible models', () => {
  const environment = temporaryEnvironment('scope-gate-models-', { EDS_PIPELINE_DB_PATH: 'pipeline.db' });
  let directory: string;
  beforeEach(async () => {
    directory = await environment.open();
  });
  afterEach(async () => {
    cleanup();
    await environment.close();
  });

  it('lists the models extraction offered for the focused component, named by export key', async () => {
    const projectPath = join(directory, 'project');
    mkdirSync(join(projectPath, 'src'), { recursive: true });
    writeFileSync(join(projectPath, 'src', 'Card.tsx'), CARD);
    writeFileSync(join(projectPath, 'src', 'Badge.tsx'), BADGE);
    const files = collectFiles(projectPath);
    if (!files.ok) throw new Error(files.failure);
    const { sessionId } = await runCompactExtractAndComposeSession({
      projectPath,
      outDir: join(directory, 'out'),
      filePaths: files.result.filePaths,
      promptOverrides: [],
    });

    const loaded = loadScopeGate(sessionId);
    if (!loaded.ok) throw new Error(loaded.message);
    expect(loaded.components.map(({ name, models }) => ({ name, models }))).toEqual([
      { name: 'Badge', models: [] },
      { name: 'Card', models: [{ property: 'meta', name: 'Card.meta' }] },
    ]);

    const view = render(
      <ScopeGateScreen sessionId={sessionId} components={loaded.components} onConfirm={vi.fn()} onQuit={vi.fn()} />,
    );
    await settle();
    view.stdin.write('l');
    await settle();
    expect(paneRows(stripAnsi(view.lastFrame() ?? ''), 'Badge')[0]).toBe('Used in');
    view.stdin.write('\x1b[B');
    await settle();
    expect(paneRows(stripAnsi(view.lastFrame() ?? ''), 'Card')).toEqual(['Possible models', '  Card.meta', 'Used in']);
  }, 30_000);
});
