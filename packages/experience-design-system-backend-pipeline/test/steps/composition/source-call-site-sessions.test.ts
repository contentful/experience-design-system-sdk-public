import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runExtractAndComposeSession } from '../../../src/index.js';
import { runAgent } from '../../../src/agents/services/run-agent.js';
import { openPipelineDb } from '../../../src/persistence/src/session/repositories/db.js';

vi.mock('../../../src/agents/services/run-agent.js', () => ({ runAgent: vi.fn() }));

const definitions = [
  {
    name: 'Button',
    content: 'export function Button({ label }: { label: string }) { return <button>{label}</button>; }',
  },
  {
    name: 'Card',
    content: [
      "import { Button as Action } from './Button';",
      'export function Card({ title }: { title: string }) {',
      '  const dormant = () => <Action label="Continue" />;',
      '  return <div>{title}<Ghost /></div>;',
      '}',
    ].join('\n'),
  },
];

describe('source call-site production wiring', () => {
  let projectPath: string;
  let files: Array<{ path: string; content: string }>;

  beforeEach(async () => {
    projectPath = await realpath(await mkdtemp(join(tmpdir(), 'source-observations-')));
    vi.stubEnv('EDS_PIPELINE_DB_PATH', join(projectPath, 'pipeline.db'));
    vi.stubEnv('DISABLE_ANALYTICS', '1');
    files = definitions.map(({ name, content }) => ({ path: join(projectPath, `${name}.tsx`), content }));
    await Promise.all(files.map(({ path, content }) => writeFile(path, content)));
    vi.mocked(runAgent).mockReset().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(projectPath, { recursive: true, force: true });
  });

  it.each([true, false])(
    'retains fresh lexical observations through a directory alias, reference=%s',
    async (hasReference) => {
      const aliasPath = join(projectPath, 'linked-project');
      await symlink(projectPath, aliasPath, 'dir');
      if (!hasReference) {
        await writeFile(
          files[1].path,
          'export function Card({ title }: { title: string }) { return <div>{title}</div>; }',
        );
      }
      const response = await runExtractAndComposeSession({
        projectPath: aliasPath,
        outDir: join(projectPath, 'alias-output'),
        filePaths: files.map(({ path }) => join(aliasPath, basename(path))),
        agent: 'claude',
        promptOverrides: [],
      });
      expect(response.sourceCallSiteEvidence).toEqual(
        hasReference
          ? [expect.objectContaining({ parent: 'Card', child: 'Button', execution: 'lexical-reference' })]
          : [],
      );
      expect(response.components.find(({ name }) => name === 'Card')?.sourcePath).toBe(join(aliasPath, 'Card.tsx'));
      const db = openPipelineDb();
      try {
        const step = db.prepare('SELECT status, outputs FROM steps WHERE session_id = ?').get(response.sessionId) as {
          status: string;
          outputs: string;
        };
        expect(step.status).toBe('complete');
        expect(JSON.parse(JSON.parse(step.outputs).compositionEvidence)).toEqual(response.sourceCallSiteEvidence);
      } finally {
        db.close();
      }
    },
  );

  it('saves explicit empty arrays on a fresh extraction without any JSX references', async () => {
    await writeFile(files[1].path, 'export function Card({ title }: { title: string }) { return <div>{title}</div>; }');
    const response = await runExtractAndComposeSession({
      projectPath,
      outDir: join(projectPath, 'output'),
      filePaths: [files[1].path],
      agent: 'claude',
      promptOverrides: [],
    });
    expect(response).toMatchObject({ sourceCallSiteEvidence: [], sourceCallSiteRejections: [] });
    const db = openPipelineDb();
    try {
      const step = db.prepare('SELECT outputs FROM steps WHERE session_id = ?').get(response.sessionId) as {
        outputs: string;
      };
      expect(JSON.parse(step.outputs)).toMatchObject({ compositionEvidence: '[]' });
    } finally {
      db.close();
    }
  });

  it('completes extraction without depending on an available composition agent', async () => {
    vi.mocked(runAgent).mockRejectedValue(new Error('agent unavailable'));
    await expect(
      runExtractAndComposeSession({
        projectPath,
        outDir: join(projectPath, 'output'),
        filePaths: files.map(({ path }) => path),
        agent: 'claude',
        promptOverrides: [],
      }),
    ).resolves.toMatchObject({ compositionPhase: 'done' });
    const db = openPipelineDb();
    try {
      expect(db.prepare("SELECT COUNT(*) AS count FROM steps WHERE status = 'complete'").get()).toEqual({ count: 1 });
      expect(runAgent).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
});
