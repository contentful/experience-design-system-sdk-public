import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import { Text } from 'ink';
import { render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CDFComponentEntry } from '@contentful/experience-design-system-types';
import { useReviewHistory, useReviewSession } from '../../../src/tui/import/steps/09-review/use-review-session.js';
import {
  createReviewHistorySnapshot,
  type ReviewSessionLoadResult,
} from '../../../src/tui/import/steps/09-review/session.js';
import type { HistorySnapshot } from '../../../src/tui/import/steps/09-review/history.js';
import type { CdfReviewEntry } from '../../../src/tui/import/steps/09-review/types.js';

const entry: CDFComponentEntry = { $type: 'component', $properties: {} };
const review = (key: string, status: CdfReviewEntry['status'] = 'needs-review'): CdfReviewEntry => ({
  componentId: `id-${key}`,
  key,
  entry,
  status,
});
const loaded = (overrides: Partial<ReviewSessionLoadResult> = {}): ReviewSessionLoadResult => ({
  entries: [review('Button')],
  tokens: [{ path: 'color.from.db', kind: 'color' }],
  error: null,
  ...overrides,
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

function mount<T>(useHook: () => T): { current: T } {
  const ref: { current: T | null } = { current: null };
  function Probe(): React.ReactElement {
    ref.current = useHook();
    return React.createElement(Text, null, '');
  }
  render(React.createElement(Probe));
  return ref as { current: T };
}

describe('useReviewSession', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'review-hook-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('shows a failure to load as an error instead of throwing', async () => {
    const loadSession = vi.fn(() => {
      throw new Error('database is locked');
    });
    const hook = mount(() => useReviewSession({ loadSession }));

    await settle();

    expect(hook.current.loadError).toContain('database is locked');
    expect(hook.current.loading).toBe(false);
  });

  it('takes the token catalog from the tokens file when there is one, instead of from the session', async () => {
    const tokensPath = join(dir, 'tokens.json');
    await writeFile(tokensPath, JSON.stringify({ color: { brand: { $type: 'color', $value: '#06f' } } }));
    const loadSession = vi.fn(() => loaded());
    const hook = mount(() => useReviewSession({ loadSession, tokensPath }));

    await settle();

    expect(hook.current.availableTokens).toEqual([{ path: 'color.brand', kind: 'color' }]);
  });

  it('reloads from the saved state, replacing the components and the catalog with what was saved', async () => {
    let result = loaded();
    const loadSession = vi.fn(() => result);
    const hook = mount(() => useReviewSession({ loadSession }));
    await settle();

    result = loaded({ entries: [review('Card', 'accepted')], tokens: [{ path: 'color.new', kind: 'color' }] });
    const returned = hook.current.reloadFromSave();
    await settle();

    expect(returned).toBe(result);
    expect(hook.current.components.map((c) => c.key)).toEqual(['Card']);
    expect(hook.current.availableTokens).toEqual([{ path: 'color.new', kind: 'color' }]);
  });

  it('keeps what is on screen when a reload finds an error, and says so', async () => {
    let result = loaded();
    const loadSession = vi.fn(() => result);
    const hook = mount(() => useReviewSession({ loadSession }));
    await settle();

    result = loaded({ entries: [], error: 'gone' });
    expect(hook.current.reloadFromSave()).toBeNull();
    await settle();

    expect(hook.current.loadError).toBe('gone');
    expect(hook.current.components.map((c) => c.key)).toEqual(['Button']);
  });
});

describe('useReviewHistory', () => {
  const setup = (components: CdfReviewEntry[], loading = false) => {
    const applied: HistorySnapshot[] = [];
    const hook = mount(() =>
      useReviewHistory({
        loading,
        components,
        createSnapshot: (entries) => createReviewHistorySnapshot(entries),
        applySnapshot: (snapshot) => applied.push(snapshot),
      }),
    );
    return { hook, applied };
  };
  const keys = (snapshot: HistorySnapshot | undefined) => snapshot?.components.map((c) => `${c.key}:${c.status}`);

  it('undoes to the state before a change and redoes it again', async () => {
    const { hook, applied } = setup([review('A')]);
    await settle();

    hook.current.pushHistorySnapshot([review('A', 'accepted')], 'accept');
    hook.current.handleUndo();
    hook.current.handleRedo();

    expect(applied.map(keys)).toEqual([['A:needs-review'], ['A:accepted']]);
  });
});
