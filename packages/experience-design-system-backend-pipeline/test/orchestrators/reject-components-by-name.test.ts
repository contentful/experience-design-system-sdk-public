import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdir } from 'node:fs/promises';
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
import { mergePreviewValidationErrorsIntoReviewSession } from '../../src/steps/selection/src/controller/review/merge-preview-validation-errors-into-review-session.js';
import { getRefineSessionPaths } from '../../src/persistence/src/review-session/repositories/review-session-paths.js';
import { saveReviewState } from '../../src/persistence/src/review-session/repositories/save-review-state.js';
import type { PreviewValidationError } from '../../src/steps/apply/src/types/contract.js';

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

const storeQualifiedButtons = (sessionId: string) => {
  const db = openPipelineDb();
  try {
    storeRawComponents(
      db,
      sessionId,
      ['src/Button.tsx', 'src/forms/Button.tsx'].map((source) => ({
        name: 'Button',
        source,
        framework: 'react' as const,
        props: [],
        slots: [],
      })),
    );
    db.prepare(`UPDATE raw_components SET status = 'generated' WHERE session_id = ?`).run(sessionId);
    bindRemoteComponents(db, sessionId, loadRawComponents(db, sessionId), []);
  } finally {
    db.close();
  }
};

it('rejects only the same-name component whose qualified key the server reported', async () => {
  const sessionId = newSession();
  storeQualifiedButtons(sessionId);

  await rejectComponentsByName(sessionId, ['FormsButton'], { artifactsRoot: join(directory, 'reviews') });

  const check = openPipelineDb();
  try {
    expect(
      check
        .prepare('SELECT source, status FROM raw_components WHERE session_id = ? ORDER BY rowid')
        .all(sessionId)
        .map((row) => ({ ...row })),
    ).toEqual([
      { source: 'src/Button.tsx', status: 'generated' },
      { source: 'src/forms/Button.tsx', status: 'generate-rejected' },
    ]);
  } finally {
    check.close();
  }
});

it('matches server validation errors on a qualified key to the review component', async () => {
  const sessionId = newSession();
  storeQualifiedButtons(sessionId);
  const artifactsRoot = join(directory, 'reviews');
  const paths = await getRefineSessionPaths(sessionId, artifactsRoot);
  await mkdir(paths.sessionDir, { recursive: true });
  const proposal = {
    name: 'Button',
    source: 'src/forms/Button.tsx',
    framework: 'react' as const,
    props: [],
    slots: [],
  };
  await saveReviewState(paths.statePath, {
    components: [
      {
        id: 'review-forms-button',
        name: 'Button',
        resolvedSourcePath: 'src/forms/Button.tsx',
        sourceCode: null,
        originalProposal: proposal,
        editedProposal: proposal,
        status: 'needs-review',
      },
    ],
  });

  const result = await mergePreviewValidationErrorsIntoReviewSession(
    sessionId,
    [
      { componentName: 'FormsButton', message: 'bad prop' },
      { componentName: 'Ghost', message: 'unknown' },
    ] as PreviewValidationError[],
    { artifactsRoot },
  );

  expect(result).toEqual({ patchedNames: ['Button'], missingNames: ['Ghost'] });
});
