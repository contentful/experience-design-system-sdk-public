import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// Regression test for the "prompt file missing from package installation" bug: `prompts/` was dropped from this
// package's `files` allowlist in e9c57cf (PR #329) and never restored, so `npm pack` silently omitted it from
// every published tarball even though the local build produces it. #466 only fixed Nx's build-cache outputs and
// looked like a fix without being one — this test asserts on what actually gets packed for npm, which is the only
// place the bug lived.
//
// Requires the package to already be built: `copy-assets` (part of this project's `build` Nx target) must have run
// so that `packages/experience-design-system-cli/prompts/` and `skills/` exist on disk before `npm pack` is asked
// to list and pack them. This project's `test` Nx target already declares `dependsOn: ["build"]`
// (packages/experience-design-system-cli/project.json), so `pnpm -F @contentful/experience-design-system-cli test`
// and `pnpm test` both build first; running `vitest run` directly in this package without a prior build will fail
// this test, not because the fix regressed.

const cliDir = fileURLToPath(new URL('../..', import.meta.url));
const backendPipelineDir = fileURLToPath(
  new URL('../../../experience-design-system-backend-pipeline', import.meta.url),
);

/** Known runtime-required asset files that must survive `npm pack`, and the source each is copied from at build time. */
const REQUIRED_ASSETS = [
  { packed: 'prompts/composition-edges.md', source: join(backendPipelineDir, 'prompts/composition-edges.md') },
  {
    packed: 'skills/select-components.md',
    source: join(backendPipelineDir, 'src/agents/skills/selection/select-components.md'),
  },
];

describe('npm pack of experience-design-system-cli', () => {
  let extractedDir: string | undefined;

  afterEach(() => {
    if (extractedDir) rmSync(extractedDir, { recursive: true, force: true });
    extractedDir = undefined;
  });

  it('lists every required asset file in the dry-run manifest', () => {
    const output = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: cliDir, encoding: 'utf8' });
    const [manifest] = JSON.parse(output) as [{ files: Array<{ path: string }> }];
    const packedPaths = manifest.files.map((file) => file.path);

    for (const asset of REQUIRED_ASSETS) {
      expect(packedPaths).toContain(asset.packed);
    }
  }, 15_000);

  it('packs each required asset byte-identical to its backend-pipeline source', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'eds-cli-pack-test-'));
    extractedDir = workDir;

    // One real `npm pack` (not --dry-run) produces the actual tarball and, with --json, its filename in a single
    // call — avoids a second `npm pack` invocation just to learn the name.
    const output = execFileSync('npm', ['pack', '--json', '--pack-destination', workDir], {
      cwd: cliDir,
      encoding: 'utf8',
    });
    const [{ filename }] = JSON.parse(output) as [{ filename: string }];

    const extractedTo = join(workDir, 'extracted');
    mkdirSync(extractedTo, { recursive: true });
    execFileSync('tar', ['-xzf', join(workDir, filename), '-C', extractedTo]);

    for (const asset of REQUIRED_ASSETS) {
      const packedContent = readFileSync(join(extractedTo, 'package', asset.packed));
      const sourceContent = readFileSync(asset.source);
      expect(packedContent.equals(sourceContent)).toBe(true);
    }
  }, 15_000);
});
