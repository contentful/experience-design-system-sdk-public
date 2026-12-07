import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { runEvidenceReader } from '../src/source-evidence/indexed-evidence/read.js';
import { writeIndexedEvidence } from '../src/source-evidence/indexed-evidence/write.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const requireEsbuild = createRequire(import.meta.resolve('@nx/esbuild'));
const esbuild = requireEsbuild.resolve('esbuild/bin/esbuild');
const directories: string[] = [];
afterEach(() => {
  directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true }));
});
function directory() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-entry-')));
  directories.push(path);
  return path;
}
function bundle(name: string, source: string) {
  const path = join(directory(), name);
  execFileSync(
    esbuild,
    [
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--loader=ts',
      `--outfile=${path}`,
      '--banner:js=import { createRequire } from "node:module"; import { fileURLToPath as validatorFileURLToPath } from "node:url"; import { dirname as validatorDirname } from "node:path"; const require = createRequire(import.meta.url); const __filename = validatorFileURLToPath(import.meta.url); const __dirname = validatorDirname(__filename);',
    ],
    { cwd: packageRoot, input: source, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  );
  return path;
}
function run(path: string, args: string[] = [], input?: string, nodeArgs: string[] = []) {
  return spawnSync(process.execPath, [...nodeArgs, path, ...args], { input, encoding: 'utf8', timeout: 10000 });
}

it('keeps reader library imports inert when folded into an executable bundle', () => {
  const consumer = bundle(
    'consumer.mjs',
    'import { IndexedEvidenceReader } from "./src/source-evidence/indexed-evidence/read.js"; process.stdout.write(JSON.stringify({reader: typeof IndexedEvidenceReader}));',
  );
  const result = run(consumer);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ reader: 'function' });
});

it('preserves direct source operations and the relocated installed reader protocol', () => {
  const records = directory();
  writeIndexedEvidence({ directory: records, input: { components: [{ name: 'Example', source: 'example.tsx' }] } });
  const installed = join(directory(), 'relocated-read.mjs');
  copyFileSync(join(packageRoot, 'dist/tools/read.mjs'), installed);
  const args = [records, 'catalog', '/components', '0', '1'];
  const expected = runEvidenceReader(args);
  const entries = [
    { path: installed, nodeArgs: [] },
    { path: join(packageRoot, 'src/source-evidence/indexed-evidence/read-cli.ts'), nodeArgs: ['--import', 'tsx/esm'] },
    { path: join(packageRoot, 'dist/src/source-evidence/indexed-evidence/read-cli.js'), nodeArgs: [] },
  ];
  for (const { path, nodeArgs } of entries) {
    const result = run(path, args, undefined, nodeArgs);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(expected);
    const batch = JSON.stringify({
      operations: [{ id: 'catalog', op: 'catalog', pointer: '/components', offset: 0, limit: 1 }],
    });
    const batched = run(path, [records, 'batch'], batch, nodeArgs);
    expect(batched.status, batched.stderr).toBe(0);
    expect(JSON.parse(batched.stdout)).toEqual(runEvidenceReader([records, 'batch'], () => batch));
    const invalid = run(path, [records, 'foreign', '/components'], undefined, nodeArgs);
    expect(invalid.status).toBe(1);
    expect(invalid.stdout).toBe('');
    expect(JSON.parse(invalid.stderr.split('\n').find((line) => line.startsWith('{'))!)).toHaveProperty('error');
  }
});
