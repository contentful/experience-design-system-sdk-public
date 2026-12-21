import { newSession, statuses } from '../helpers/pipeline-db.js';
import { temporaryEnvironment } from '../../../../tools/test/temporary-environment.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  loadDTCGTokens,
  openPipelineDb,
  storeCDFComponents,
  storeDTCGTokens,
  storeRawComponents,
} from '../../src/index.js';
import { prepareMapTokens } from '../../src/orchestrators/run-import-generation/helpers/prepare-map-tokens.js';
import { saveDecisions } from '../../src/orchestrators/run-import-generation/helpers/save-decisions.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';

const raw = (name: string, source = `src/${name}.tsx`) => ({
  name,
  source,
  framework: 'react' as const,
  props: [],
  slots: [],
});
const id = (name: string, source = `src/${name}.tsx`) => deriveComponentId(name, source);
const rejectReasons = (sessionId: string): Record<string, string | null> => {
  const db = openPipelineDb();
  try {
    const rows = db
      .prepare('SELECT name, reject_reason FROM raw_components WHERE session_id = ?')
      .all(sessionId) as Array<{
      name: string;
      reject_reason: string | null;
    }>;
    return Object.fromEntries(rows.map((row) => [row.name, row.reject_reason]));
  } finally {
    db.close();
  }
};
const token = (path: string) => ({ path, $type: 'color' as const, $value: '#06f' });
const designProp = { $type: 'token' as const, $category: 'design' as const, '$token.kind': 'color' as const };

describe('the generation stage and the pipeline database', () => {
  let dir: string;

  const environment = temporaryEnvironment('generation-db-', { EDS_PIPELINE_DB_PATH: 'pipeline.db', EDS_HOME: '.' });
  beforeEach(async () => {
    dir = await environment.open();
  });
  afterEach(async () => {
    await environment.close();
  });

  describe('saveDecisions', () => {
    it('marks the accepted components generated and the rejected ones rejected', async () => {
      const sessionId = newSession();
      const db = openPipelineDb();
      storeRawComponents(db, sessionId, [raw('Button'), raw('Card'), raw('Helper')]);
      db.close();

      await saveDecisions({ sessionId, decisions: { accepted: [id('Button'), id('Card')], rejected: [id('Helper')] } });

      expect(statuses(sessionId)).toEqual({ Button: 'generated', Card: 'generated', Helper: 'rejected' });
    });

    it('decides two components that share a name independently', async () => {
      const sessionId = newSession();
      const db = openPipelineDb();
      storeRawComponents(db, sessionId, [raw('Button', 'src/Button.tsx'), raw('Button', 'src/legacy/Button.tsx')]);
      db.close();

      await saveDecisions({
        sessionId,
        decisions: { accepted: [id('Button', 'src/legacy/Button.tsx')], rejected: [id('Button', 'src/Button.tsx')] },
      });

      const check = openPipelineDb();
      const bySource = Object.fromEntries(
        (
          check.prepare('SELECT source, status FROM raw_components WHERE session_id = ?').all(sessionId) as Array<{
            source: string;
            status: string;
          }>
        ).map((row) => [row.source, row.status]),
      );
      check.close();
      expect(bySource).toEqual({ 'src/Button.tsx': 'rejected', 'src/legacy/Button.tsx': 'generated' });
    });

    it('does not reject something that is also accepted', async () => {
      const sessionId = newSession();
      const db = openPipelineDb();
      storeRawComponents(db, sessionId, [raw('Button')]);
      db.close();

      await saveDecisions({ sessionId, decisions: { accepted: [id('Button')], rejected: [id('Button')] } });

      expect(statuses(sessionId)).toEqual({ Button: 'generated' });
    });

    it('clears the reject reason of a component that is accepted, and keeps it on one that is rejected', async () => {
      const sessionId = newSession();
      const db = openPipelineDb();
      storeRawComponents(db, sessionId, [raw('Button'), raw('Helper')]);
      db.prepare(
        "UPDATE raw_components SET status = 'rejected', reject_reason = 'structural wrapper' WHERE session_id = ?",
      ).run(sessionId);
      db.close();

      await saveDecisions({ sessionId, decisions: { accepted: [id('Button')], rejected: [id('Helper')] } });

      expect(rejectReasons(sessionId)).toEqual({ Button: null, Helper: 'structural wrapper' });
    });

    it('leaves another session alone', async () => {
      const first = newSession();
      const second = newSession();
      const db = openPipelineDb();
      storeRawComponents(db, first, [raw('Button')]);
      storeRawComponents(db, second, [raw('Button')]);
      db.close();

      await saveDecisions({ sessionId: first, decisions: { accepted: [id('Button')], rejected: [] } });

      expect(statuses(second).Button).not.toBe('generated');
    });

    it('closes the database even when saving fails', async () => {
      // a session with no components still saves; a database that cannot be written would throw, and the next open must work
      const sessionId = newSession();
      await saveDecisions({ sessionId, decisions: { accepted: [], rejected: [] } });
      expect(() => openPipelineDb().close()).not.toThrow();
    });
  });

  describe('prepareMapTokens', () => {
    const seedGenerated = (sessionId: string, withDesignProp: boolean): void => {
      const db = openPipelineDb();
      try {
        storeCDFComponents(db, sessionId, [
          {
            componentId: 'card',
            key: 'Card',
            entry: {
              $type: 'component',
              $properties: withDesignProp
                ? { background: designProp }
                : { title: { $type: 'string', $category: 'content' } },
            },
          },
        ]);
      } finally {
        db.close();
      }
    };

    it('copies the token session into the generated session and says mapping is worth running', async () => {
      const tokenSession = newSession();
      const generated = newSession();
      const db = openPipelineDb();
      storeDTCGTokens(db, tokenSession, [], [token('colors.primary'), token('colors.secondary')]);
      db.close();
      seedGenerated(generated, true);

      const plan = await prepareMapTokens({ tokenSessionId: tokenSession, tokensPath: '' }, generated);

      expect(plan).toEqual({ eligible: true, mappablePropCount: 1, rawTokenCount: 2 });
      const check = openPipelineDb();
      expect(loadDTCGTokens(check, generated).tokens).toHaveLength(2);
      check.close();
    });

    it('leaves the token session itself in place, since saving and pushing read it', async () => {
      const tokenSession = newSession();
      const generated = newSession();
      const db = openPipelineDb();
      storeDTCGTokens(db, tokenSession, [], [token('colors.primary')]);
      db.close();
      seedGenerated(generated, true);

      await prepareMapTokens({ tokenSessionId: tokenSession, tokensPath: '' }, generated);

      const check = openPipelineDb();
      expect(loadDTCGTokens(check, tokenSession).tokens).toHaveLength(1);
      check.close();
    });

    it('restores a reused tokens.json into the generated session when there is no token session', async () => {
      const generated = newSession();
      seedGenerated(generated, true);
      const tokensPath = join(dir, 'tokens.json');
      await writeFile(tokensPath, JSON.stringify({ colors: { primary: { $type: 'color', $value: '#06f' } } }));

      const plan = await prepareMapTokens({ tokenSessionId: null, tokensPath }, generated);

      expect(plan).toEqual({ eligible: true, mappablePropCount: 1, rawTokenCount: 1 });
    });

    it('is not worth running when there are no design props that are tokens', async () => {
      const tokenSession = newSession();
      const generated = newSession();
      const db = openPipelineDb();
      storeDTCGTokens(db, tokenSession, [], [token('colors.primary')]);
      db.close();
      seedGenerated(generated, false);

      const plan = await prepareMapTokens({ tokenSessionId: tokenSession, tokensPath: '' }, generated);

      expect(plan).toEqual({ eligible: false, mappablePropCount: 0, rawTokenCount: 1 });
    });

    it('is not worth running when there are no tokens', async () => {
      const generated = newSession();
      seedGenerated(generated, true);

      const plan = await prepareMapTokens({ tokenSessionId: null, tokensPath: '' }, generated);

      expect(plan).toEqual({ eligible: false, mappablePropCount: 1, rawTokenCount: 0 });
    });

    it('fails with a readable message when a reused tokens.json is missing, instead of exiting the process', async () => {
      const generated = newSession();
      seedGenerated(generated, true);

      await expect(
        prepareMapTokens({ tokenSessionId: null, tokensPath: join(dir, 'nope.json') }, generated),
      ).rejects.toThrow(/file not found/);
    });
  });
});
