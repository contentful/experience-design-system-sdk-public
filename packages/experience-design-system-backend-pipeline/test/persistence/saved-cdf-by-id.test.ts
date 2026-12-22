import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { CDFComponentEntry } from '@contentful/experience-design-system-types';
import {
  applyScopeDecisions,
  getOrCreateSession,
  loadCDFComponents,
  loadComponentRationale,
  loadComponentReviewMetadata,
  loadRawComponents,
  openPipelineDb,
  rejectGeneratedComponents,
  storeCDFComponents,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';

let db: DatabaseSync | undefined;
afterEach(() => db?.close());

const entry = (description: string): CDFComponentEntry => ({
  $type: 'component',
  $description: description,
  $properties: { label: { $type: 'string', $category: 'content' } },
});

function twoButtons() {
  db = openPipelineDb(':memory:');
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  storeRawComponents(
    db,
    sessionId,
    ['src/Button.tsx', 'src/legacy/Button.tsx'].map((source) => ({
      name: 'Button',
      source,
      framework: 'react' as const,
      props: [{ name: 'label', type: 'string', required: false }],
      slots: [],
    })),
  );
  const rows = loadRawComponents(db, sessionId);
  const primary = rows.find((row) => row.source === 'src/Button.tsx')!.component_id;
  const legacy = rows.find((row) => row.source === 'src/legacy/Button.tsx')!.component_id;
  applyScopeDecisions(db, sessionId, { accepted: [primary, legacy], rejected: [] });
  return { db, sessionId, primary, legacy };
}

describe('the saved CDF of two components that share a name', () => {
  it('saves, loads and rejects each one by its own id', () => {
    const { db, sessionId, primary, legacy } = twoButtons();
    storeCDFComponents(db, sessionId, [
      { componentId: primary, key: 'Button', entry: entry('Primary') },
      { componentId: legacy, key: 'Button', entry: entry('Legacy') },
    ]);

    expect(
      loadCDFComponents(db, sessionId).map(({ componentId, key, entry }) => [componentId, key, entry.$description]),
    ).toEqual([
      [primary, 'Button', 'Primary'],
      [legacy, 'Button', 'Legacy'],
    ]);
    expect(loadCDFComponents(db, sessionId, [legacy]).map((row) => row.entry.$description)).toEqual(['Legacy']);

    rejectGeneratedComponents(db, sessionId, [legacy]);
    expect(loadCDFComponents(db, sessionId).map((row) => row.componentId)).toEqual([primary]);
  });

  it('updates only the edited one', () => {
    const { db, sessionId, primary, legacy } = twoButtons();
    storeCDFComponents(db, sessionId, [
      { componentId: primary, key: 'Button', entry: entry('Primary') },
      { componentId: legacy, key: 'Button', entry: entry('Legacy') },
    ]);
    storeCDFComponents(db, sessionId, [{ componentId: legacy, key: 'Button', entry: entry('Edited') }]);

    expect(loadCDFComponents(db, sessionId).map((row) => row.entry.$description)).toEqual(['Primary', 'Edited']);
  });

  it('reads review metadata and rationale by id', () => {
    const { db, sessionId, legacy } = twoButtons();

    expect(loadComponentReviewMetadata(db, sessionId, legacy)?.componentSource).toBe('src/legacy/Button.tsx');
    expect(loadComponentRationale(db, sessionId, legacy)?.name).toBe('Button');
  });
});
