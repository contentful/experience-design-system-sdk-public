import { describe, expect, it } from 'vitest';
import { isExcludedTreePath } from '../../src/constants/file-patterns.js';

describe('isExcludedTreePath', () => {
  it.each([
    ['/repo/dist/a.ts', '/repo'],
    ['/repo/packages/ui/Build/a.ts', '/repo'],
    ['/repo/NODE_MODULES/x/a.ts', '/repo'],
    ['/repo/node_modules/.pnpm/x/a.ts', '/repo'],
    ['C:\\repo\\packages\\ui\\dist\\a.ts', 'C:\\repo'],
    ['/Repo/dist/a.ts', '/repo/'],
    ['dist/a.ts', undefined],
    ['/repo/.storybook/a.ts', '/repo'],
    ['/repo/packages/ui/.cache/x/a.ts', '/repo'],
  ])('excludes %s under %s', (path, root) => expect(isExcludedTreePath(path, root)).toBe(true));

  it.each([
    ['/ci/build/repo/src/a.ts', '/ci/build/repo'],
    ['/repo/src/distance.ts', '/repo'],
    ['/repo/src/builder/a.ts', '/repo'],
    ['/repo/src/.eslintrc.js', '/repo'],
    ['/home/.ci/repo/src/a.ts', '/home/.ci/repo'],
    ['C:\\ci\\build\\repo\\src\\a.ts', 'C:\\ci\\build\\repo'],
  ])('keeps %s under %s', (path, root) => expect(isExcludedTreePath(path, root)).toBe(false));
});
