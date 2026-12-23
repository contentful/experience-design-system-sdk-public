import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyScopeDecisions,
  getOrCreateSession,
  loadCDFComponents,
  loadRawComponents,
  openPipelineDb,
  storeCDFComponents,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { sessionComponentReferences } from '../../src/persistence/src/session/repositories/component-links.js';
import {
  applyGenerationReply,
  parseGenerationReply,
} from '../../src/orchestrators/run-generate-components-session/helpers/apply-generation-reply.js';

let db: DatabaseSync | undefined;
afterEach(() => db?.close());

function alert() {
  db = openPipelineDb(':memory:');
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  storeRawComponents(db, sessionId, [
    {
      name: 'Alert',
      source: 'src/Alert.tsx',
      framework: 'react',
      props: [
        {
          name: 'tone',
          type: "'info' | 'warning' | string",
          required: false,
          allowedValues: ['info', 'warning'],
          defaultValue: 'info',
        },
      ],
      slots: [],
    },
  ]);
  const [row] = loadRawComponents(db, sessionId);
  applyScopeDecisions(db, sessionId, { accepted: [row!.component_id], rejected: [] });
  return { db, sessionId, componentId: row!.component_id };
}

function generate(tone: Record<string, unknown>) {
  const { db, sessionId, componentId } = alert();
  const reply = parseGenerationReply(
    JSON.stringify({
      tool: 'classify_prop',
      prop: 'tone',
      cdf_type: 'string',
      cdf_category: 'design',
      reason: 'Open union.',
      ...tone,
    }),
  );
  const check = applyGenerationReply(
    db,
    sessionId,
    { componentId, name: 'Alert', props: [{ name: 'tone' }], slots: [] },
    reply,
    sessionComponentReferences(db, sessionId),
  );
  expect(check).toMatchObject({ ok: true });
  return { db, sessionId, tone: () => loadCDFComponents(db, sessionId)[0]!.entry.$properties.tone };
}

describe('clearing extracted allowed values and defaults', () => {
  it('keeps the extracted values and default when the call leaves them out', () => {
    expect(generate({}).tone()).toMatchObject({ $values: ['info', 'warning'], $default: 'info' });
  });

  it('emits an open string when the call clears the values', () => {
    const tone = generate({ values: null }).tone();
    expect(tone).not.toHaveProperty('$values');
    expect(tone).toMatchObject({ $type: 'string', $default: 'info' });
  });

  it('emits no default when the call clears the default', () => {
    const tone = generate({ default: null }).tone();
    expect(tone).not.toHaveProperty('$default');
    expect(tone).toMatchObject({ $values: ['info', 'warning'] });
  });

  it('keeps cleared values and default cleared through a review save', () => {
    const { db, sessionId, tone } = generate({ values: null, default: null });
    storeCDFComponents(db, sessionId, loadCDFComponents(db, sessionId));
    expect(tone()).toEqual({ $type: 'string', $category: 'design' });
  });
});
