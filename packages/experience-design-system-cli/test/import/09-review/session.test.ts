import { createHistoryStack } from '../../../src/tui/import/steps/09-review/history.js';
import { describe, expect, it } from 'vitest';
import type { CDFComponentEntry } from '@contentful/experience-design-system-types';
import { createReviewHistorySnapshot } from '../../../src/tui/import/steps/09-review/session.js';
import type { CdfReviewEntry, ReviewComponentStatus } from '../../../src/tui/import/steps/09-review/types.js';

const entry: CDFComponentEntry = { $type: 'component', $properties: {} };
const review = (key: string, status: CdfReviewEntry['status']): CdfReviewEntry => ({
  componentId: `id-${key}`,
  key,
  entry,
  status,
});

describe('review history', () => {
  describe('createReviewHistorySnapshot', () => {
    it('copies the undo snapshot instead of sharing it', () => {
      const undo = new Map<string, ReviewComponentStatus>([['A', 'accepted']]);
      const snapshot = createReviewHistorySnapshot([review('A', 'rejected')], {
        autoRejected: ['B'],
        undoSnapshot: undo,
      });
      undo.set('C', 'rejected');

      expect(snapshot.autoRejected).toEqual(['B']);
      expect([...snapshot.undoSnapshot!]).toEqual([['A', 'accepted']]);
    });
  });
});

it('restores warning metadata through cloned undo and redo snapshots', () => {
  const warned = { ...review('Button', 'needs-review'), generationError: 'Unknown slot' };
  const history = createHistoryStack(createReviewHistorySnapshot([warned]));
  history.push(createReviewHistorySnapshot([review('Button', 'reviewed')]), 'repair');
  expect(history.undo()?.components[0]).toMatchObject({ generationError: 'Unknown slot' });
  expect(history.redo()?.components[0]).not.toHaveProperty('generationError');
});

it('keeps the id of each same-name component through undo', () => {
  const pair = [
    { ...review('Button', 'accepted'), componentId: 'primary' },
    { ...review('Button', 'rejected'), componentId: 'legacy' },
  ];
  const history = createHistoryStack(createReviewHistorySnapshot(pair));
  history.push(createReviewHistorySnapshot([]), 'clear');
  expect(history.undo()?.components.map((component) => [component.componentId, component.status])).toEqual([
    ['primary', 'accepted'],
    ['legacy', 'rejected'],
  ]);
});
