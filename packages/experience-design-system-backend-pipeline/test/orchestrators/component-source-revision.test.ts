import { describe, expect, it } from 'vitest';
import { componentSourceRevision } from '../../src/orchestrators/run-generate-components-session/helpers/component-source-revision.js';
import type { CapturedSourceReader } from '../../src/persistence/src/session/repositories/source-evidence-store/reader.js';

const store = (files: Array<[path: string, hash: string | null]>, pageSize = 100) =>
  ({
    ownerFiles: (_id: string, { offset = 0 }: { offset?: number } = {}) => {
      const entries = files.slice(offset, offset + pageSize).map(([canonicalPath, textHash]) => ({
        file: { canonicalPath, textHash },
        roles: ['definition'],
      }));
      const next = offset + pageSize;
      return { entries, offset, total: files.length, nextOffset: next < files.length ? next : null };
    },
  }) as unknown as CapturedSourceReader;

describe('component source revision', () => {
  it('is the same for the same files in any order, across pages', () => {
    const files: Array<[string, string]> = [
      ['src/Card.tsx', 'a'],
      ['src/index.ts', 'b'],
      ['src/card.css.ts', 'c'],
    ];
    expect(componentSourceRevision(store(files, 2), 'c1')).toBe(
      componentSourceRevision(store([...files].reverse()), 'c1'),
    );
  });

  it('changes when a file changes, and is absent without owner files', () => {
    const before = componentSourceRevision(store([['src/Card.tsx', 'a']]), 'c1');
    expect(componentSourceRevision(store([['src/Card.tsx', 'b']]), 'c1')).not.toBe(before);
    expect(componentSourceRevision(store([]), 'c1')).toBeUndefined();
  });

  it('is absent when any owner file has no text hash', () => {
    expect(
      componentSourceRevision(
        store([
          ['src/Card.tsx', 'a'],
          ['src/index.ts', null],
        ]),
        'c1',
      ),
    ).toBeUndefined();
  });
});
