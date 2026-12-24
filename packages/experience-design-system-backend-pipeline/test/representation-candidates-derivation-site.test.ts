import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';

const packages = join(import.meta.dirname, '..', '..');

it('derives representation candidates in exactly one source file', () => {
  const callers = readdirSync(packages, { withFileTypes: true })
    .map((entry) => join(packages, entry.name, 'src'))
    .filter((src) => existsSync(src))
    .flatMap((src) => readdirSync(src, { recursive: true }).map((path) => join(src, String(path))))
    .filter(
      (path) =>
        path.endsWith('.ts') &&
        /(?<!function )prepareAnalysisRepresentationCandidates\(/.test(readFileSync(path, 'utf8')),
    )
    .map((path) => relative(packages, path));
  expect(callers).toEqual([
    'experience-design-system-backend-pipeline/src/persistence/src/session/repositories/representation-candidates.ts',
  ]);
});
