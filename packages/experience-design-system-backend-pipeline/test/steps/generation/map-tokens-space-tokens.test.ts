import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sessionDb from '../../../src/persistence/src/session/repositories/db.js';
import { createRawTokens } from '../../../src/persistence/src/session/repositories/tokens/write.js';
import { replaceRemoteEntities } from '../../../src/persistence/src/session/repositories/remote-entities.js';
import { runMapTokens } from '../../../src/steps/generation/src/controller/map-tokens/run-map-tokens.js';
import type { FetchedContentfulEntities } from '../../../src/steps/generation/src/types/existing-entities.js';

const SPACE_TOKENS_HEADING = 'Existing design tokens in the target Contentful space (JSON)';

const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

function sessionWithMappableProp(withSpace: boolean) {
  const db = sessionDb.openPipelineDb(':memory:');
  const open = vi.spyOn(sessionDb, 'openPipelineDb').mockReturnValue(db);
  const close = vi.spyOn(db, 'close').mockImplementation(() => {});
  restores.push(() => {
    open.mockRestore();
    close.mockRestore();
    db.close();
  });
  const { sessionId } = sessionDb.getOrCreateSession(db, undefined, undefined, { command: 'generate components' });
  sessionDb.storeCDFComponents(db, sessionId, [
    {
      componentId: 'review-button',
      key: 'Button',
      entry: {
        $type: 'component',
        $properties: { color: { $type: 'token', $category: 'design', $token: { kind: 'color' } } },
      } as never,
    },
  ]);
  createRawTokens(db, sessionId, [{ path: 'color.brand', $type: 'color', $value: '#000' }]);
  if (withSpace)
    replaceRemoteEntities(
      db,
      sessionId,
      JSON.parse(
        readFileSync(new URL('../../persistence/fixtures/space-response.json', import.meta.url), 'utf8'),
      ) as FetchedContentfulEntities,
    );
  return sessionId;
}

describe('map tokens and the space tokens', () => {
  it('lists the stored space tokens in the prompt', async () => {
    const sessionId = sessionWithMappableProp(true);
    const result = await runMapTokens({ sessionId, agent: 'skipped', printPrompt: true });

    expect(result.type).toBe('printed-prompt');
    const prompt = result.type === 'printed-prompt' ? result.prompt : '';
    expect(prompt).toContain(SPACE_TOKENS_HEADING);
    expect(prompt).toContain('{"id":"tok-brand","name":"color.brand","type":"DTCG.Color"}');
    expect(prompt).toContain('{"id":"tok-space-md","name":"spacing/md","type":"DTCG.Dimension"}');
  });

  it('leaves the space tokens out when the session has none', async () => {
    const sessionId = sessionWithMappableProp(false);
    const result = await runMapTokens({ sessionId, agent: 'skipped', printPrompt: true });

    expect(result.type).toBe('printed-prompt');
    expect(result.type === 'printed-prompt' ? result.prompt : '').not.toContain(SPACE_TOKENS_HEADING);
  });
});
