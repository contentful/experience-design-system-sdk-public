import { afterEach, beforeEach, expect, it } from 'vitest';
import { join } from 'node:path';
import { temporaryEnvironment } from '../../../../tools/test/temporary-environment.js';
import { newSession } from '../helpers/pipeline-db.js';
import { loadRawComponents, openPipelineDb, storeRawComponents } from '../../src/index.js';
import {
  loadRemoteEntities,
  replaceRemoteEntities,
} from '../../src/persistence/src/session/repositories/remote-entities.js';
import { bindRemoteComponents } from '../../src/persistence/src/session/services/component-identity.js';
import { spaceWithComponents } from '../helpers/space-entities.js';
import { rejectComponentsByName } from '../../src/steps/selection/src/controller/review/reject-components-by-name.js';

const environment = temporaryEnvironment('reject-by-name-', { EDS_PIPELINE_DB_PATH: 'pipeline.db' });
let directory: string;
beforeEach(async () => {
  directory = await environment.open();
});
afterEach(async () => {
  await environment.close();
});

it('rejects every component with a name the server reported, and leaves the others', async () => {
  const sessionId = newSession();
  const db = openPipelineDb();
  try {
    storeRawComponents(
      db,
      sessionId,
      [
        ['Button', 'src/Button.tsx'],
        ['Button', 'src/legacy/Button.tsx'],
        ['Card', 'src/Card.tsx'],
      ].map(([name, source]) => ({ name: name!, source: source!, framework: 'react' as const, props: [], slots: [] })),
    );
    db.prepare(`UPDATE raw_components SET status = 'generated' WHERE session_id = ?`).run(sessionId);
  } finally {
    db.close();
  }

  await rejectComponentsByName(sessionId, ['Button'], { artifactsRoot: join(directory, 'reviews') });

  const check = openPipelineDb();
  try {
    expect(
      check
        .prepare('SELECT source, status FROM raw_components WHERE session_id = ? ORDER BY rowid')
        .all(sessionId)
        .map((row) => ({ ...row })),
    ).toEqual([
      { source: 'src/Button.tsx', status: 'generate-rejected' },
      { source: 'src/legacy/Button.tsx', status: 'generate-rejected' },
      { source: 'src/Card.tsx', status: 'generated' },
    ]);
  } finally {
    check.close();
  }
});

it('rejects a bound component by the space id it exports under', async () => {
  const sessionId = newSession();
  const db = openPipelineDb();
  try {
    storeRawComponents(
      db,
      sessionId,
      [
        ['Card', 'src/Card.tsx'],
        ['Panel', 'src/Panel.tsx'],
      ].map(([name, source]) => ({ name: name!, source: source!, framework: 'react' as const, props: [], slots: [] })),
    );
    db.prepare(`UPDATE raw_components SET status = 'generated' WHERE session_id = ?`).run(sessionId);
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['card']));
    bindRemoteComponents(
      db,
      sessionId,
      loadRawComponents(db, sessionId),
      loadRemoteEntities(db, sessionId)!.components,
    );
  } finally {
    db.close();
  }

  await rejectComponentsByName(sessionId, ['card'], { artifactsRoot: join(directory, 'reviews') });

  const check = openPipelineDb();
  try {
    expect(
      check
        .prepare('SELECT name, status FROM raw_components WHERE session_id = ? ORDER BY rowid')
        .all(sessionId)
        .map((row) => ({ ...row })),
    ).toEqual([
      { name: 'Card', status: 'generate-rejected' },
      { name: 'Panel', status: 'generated' },
    ]);
  } finally {
    check.close();
  }
});
