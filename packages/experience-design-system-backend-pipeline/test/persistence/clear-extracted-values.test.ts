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
import { releaseHeldComponents } from '../../src/persistence/src/session/repositories/held-components.js';
import {
  applyGenerationReply,
  holdGenerationReply,
  parseGenerationReply,
} from '../../src/orchestrators/run-generate-components-session/helpers/apply-generation-reply.js';

let db: DatabaseSync | undefined;
afterEach(() => db?.close());

const tonePropDefinition = {
  name: 'tone',
  type: "'info' | 'warning' | string",
  required: false,
  allowedValues: ['info', 'warning'],
  defaultValue: 'info',
};

function alert() {
  db = openPipelineDb(':memory:');
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  storeRawComponents(db, sessionId, [
    {
      name: 'Alert',
      source: 'src/Alert.tsx',
      framework: 'react',
      props: [tonePropDefinition],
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
  return {
    db,
    sessionId,
    componentId,
    tone: () => loadCDFComponents(db, sessionId)[0]!.entry.$properties.tone,
    stored: (sql: string) => db.prepare(sql).get(sessionId, componentId) as Record<string, unknown>,
  };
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

  it('keeps the extracted values when the call sends an empty list', () => {
    expect(generate({ values: [] }).tone()).toMatchObject({ $values: ['info', 'warning'] });
  });

  it('stores no allowed values for a token prop that clears them', () => {
    const { stored } = generate({ cdf_type: 'token', values: null });
    expect(
      stored('SELECT count(*) AS n FROM raw_prop_allowed_values WHERE session_id = ? AND component_id = ?').n,
    ).toBe(0);
  });

  it('stores SQL NULL when a richtext prop clears its default', () => {
    const { stored, tone } = generate({ cdf_type: 'richtext', cdf_category: 'content', values: null, default: null });
    expect(
      stored(
        "SELECT typeof(default_value) AS t FROM raw_props WHERE session_id = ? AND component_id = ? AND name = 'tone'",
      ).t,
    ).toBe('null');
    expect(tone()).not.toHaveProperty('$default');
  });

  it('still loads an old "null" default string as no default', () => {
    const { db, sessionId, componentId, tone } = generate({});
    db.prepare("UPDATE raw_props SET default_value = 'null' WHERE session_id = ? AND component_id = ?").run(
      sessionId,
      componentId,
    );
    expect(tone()).not.toHaveProperty('$default');
  });
});

describe('held components', () => {
  it('keep extracted values and default left out of the call through the draft and a review save', () => {
    const { db, sessionId, componentId } = alert();
    const stdout = JSON.stringify({ tool: 'classify_prop', prop: 'tone', cdf_type: 'string', cdf_category: 'design' });
    holdGenerationReply(db, sessionId, { componentId, name: 'Alert', props: [tonePropDefinition], slots: [] }, stdout, {
      reason: 'Preflight failed.',
      callId: 'components:alert:1',
    });
    const held = () => loadCDFComponents(db, sessionId, undefined, { includeHeld: true })[0]!;
    expect(held().entry.$properties.tone).toEqual({
      $type: 'string',
      $category: 'design',
      $values: ['info', 'warning'],
      $default: 'info',
    });
    storeCDFComponents(db, sessionId, [held()]);
    expect(held().entry.$properties.tone).toMatchObject({ $values: ['info', 'warning'], $default: 'info' });
  });

  it('show the extracted values, not an earlier held guess, when the next run leaves values out', () => {
    const { db, sessionId, componentId } = alert();
    const hold = (call: Record<string, unknown>) =>
      holdGenerationReply(
        db,
        sessionId,
        { componentId, name: 'Alert', props: loadRawComponents(db, sessionId)[0]!.props, slots: [] },
        JSON.stringify({ tool: 'classify_prop', prop: 'tone', cdf_type: 'string', cdf_category: 'design', ...call }),
        { reason: 'Preflight failed.', callId: 'components:alert:1' },
      );
    hold({ values: ['x', 'y', 'z'] });
    hold({});
    expect(loadCDFComponents(db, sessionId, undefined, { includeHeld: true })[0]!.entry.$properties.tone).toMatchObject(
      { $values: ['info', 'warning'], $default: 'info' },
    );
  });

  it('do not bring back a default the reviewer removed when released and saved', () => {
    const { db, sessionId, componentId } = alert();
    holdGenerationReply(
      db,
      sessionId,
      { componentId, name: 'Alert', props: [tonePropDefinition], slots: [] },
      JSON.stringify({ tool: 'classify_prop', prop: 'tone', cdf_type: 'string', cdf_category: 'design' }),
      { reason: 'Preflight failed.', callId: 'components:alert:1' },
    );
    const held = loadCDFComponents(db, sessionId, undefined, { includeHeld: true })[0]!;
    const { $default: _removed, ...tone } = held.entry.$properties.tone!;
    storeCDFComponents(db, sessionId, [{ ...held, entry: { ...held.entry, $properties: { tone } } }]);
    storeCDFComponents(db, sessionId, releaseHeldComponents(db, sessionId, [componentId]));
    const released = loadCDFComponents(db, sessionId)[0]!.entry.$properties.tone;
    expect(released).not.toHaveProperty('$default');
    expect(released).toMatchObject({ $values: ['info', 'warning'] });
  });
});
