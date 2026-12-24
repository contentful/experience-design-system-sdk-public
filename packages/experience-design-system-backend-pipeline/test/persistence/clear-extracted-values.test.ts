import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyScopeDecisions,
  getOrCreateSession,
  loadCDFComponents,
  loadRawComponents,
  openPipelineDb,
  seedDefaultsFromChangedItems,
  storeCDFComponents,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { sessionComponentReferences } from '../../src/persistence/src/session/repositories/component-links.js';
import { replaceRemoteBindings } from '../../src/persistence/src/session/repositories/remote-bindings.js';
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

function reply(tone: Record<string, unknown>) {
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
  return {
    check,
    db,
    sessionId,
    componentId,
    tone: () => loadCDFComponents(db, sessionId)[0]!.entry.$properties.tone,
    stored: (sql: string) => db.prepare(sql).get(sessionId, componentId) as Record<string, unknown>,
  };
}

function generate(tone: Record<string, unknown>) {
  const generated = reply(tone);
  expect(generated.check).toMatchObject({ ok: true });
  return generated;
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
    const tone = generate({ default_intent: { action: 'clear' } }).tone();
    expect(tone).not.toHaveProperty('$default');
    expect(tone).toMatchObject({ $values: ['info', 'warning'] });
  });

  it('sets the default from a set intent or a plain default', () => {
    expect(generate({ default_intent: { action: 'set', value: 'warning' } }).tone()).toMatchObject({
      $default: 'warning',
    });
    expect(generate({ default: 'warning' }).tone()).toMatchObject({ $default: 'warning' });
  });

  it('keeps the extracted default for an absent intent', () => {
    expect(generate({ default_intent: { action: 'absent' } }).tone()).toMatchObject({ $default: 'info' });
  });

  it('rejects a null default and a default sent with a default intent', () => {
    expect(reply({ default: null }).check).toMatchObject({ ok: false });
    expect(reply({ default: 'info', default_intent: { action: 'clear' } }).check).toMatchObject({ ok: false });
  });

  it('keeps cleared values and default cleared through a review save', () => {
    const { db, sessionId, tone } = generate({ values: null, default_intent: { action: 'clear' } });
    storeCDFComponents(db, sessionId, loadCDFComponents(db, sessionId));
    expect(tone()).toEqual({ $type: 'string', $category: 'design' });
  });

  it('keeps a set default and an omitted one through a review save', () => {
    for (const [call, expected] of [
      [{ default_intent: { action: 'set', value: 'warning' } }, 'warning'],
      [{ default_intent: { action: 'absent' } }, 'info'],
      [{}, 'info'],
    ] as const) {
      const { db, sessionId, tone } = generate(call);
      storeCDFComponents(db, sessionId, loadCDFComponents(db, sessionId));
      expect(tone()).toMatchObject({ $default: expected });
    }
  });

  it('drops an empty-string default removed in a review save', () => {
    const { db, sessionId, tone } = generate({ values: null, default: '' });
    expect(tone()).toMatchObject({ $default: '' });
    const [component] = loadCDFComponents(db, sessionId);
    const { $default: _removed, ...kept } = component!.entry.$properties.tone!;
    storeCDFComponents(db, sessionId, [{ ...component!, entry: { ...component!.entry, $properties: { tone: kept } } }]);
    expect(tone()).not.toHaveProperty('$default');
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

  it('still treats a richtext null default as no default', () => {
    const tone = generate({ cdf_type: 'richtext', cdf_category: 'content', values: null, default: null }).tone();
    expect(tone).not.toHaveProperty('$default');
  });

  it('stores the cleared marker when a richtext prop clears its default', () => {
    const { stored, tone } = generate({
      cdf_type: 'richtext',
      cdf_category: 'content',
      values: null,
      default_intent: { action: 'clear' },
    });
    expect(
      stored("SELECT default_value FROM raw_props WHERE session_id = ? AND component_id = ? AND name = 'tone'")
        .default_value,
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
  it('store a cleared default as cleared when released', () => {
    const { db, sessionId, componentId } = alert();
    const stdout = JSON.stringify({
      tool: 'classify_prop',
      prop: 'tone',
      cdf_type: 'string',
      cdf_category: 'design',
      default_intent: { action: 'clear' },
    });
    holdGenerationReply(db, sessionId, { componentId, name: 'Alert', props: [tonePropDefinition], slots: [] }, stdout, {
      reason: 'Preflight failed.',
      callId: 'components:alert:1',
    });
    storeCDFComponents(db, sessionId, releaseHeldComponents(db, sessionId, [componentId]));
    expect(
      db
        .prepare("SELECT default_value FROM raw_props WHERE session_id = ? AND component_id = ? AND name = 'tone'")
        .get(sessionId, componentId),
    ).toEqual({ default_value: 'null' });
  });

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

  it('follow a set or clear default intent through release and save', () => {
    for (const [intent, expected] of [
      [{ action: 'set', value: 'warning' }, 'warning'],
      [{ action: 'clear' }, undefined],
    ] as const) {
      const { db, sessionId, componentId } = alert();
      holdGenerationReply(
        db,
        sessionId,
        { componentId, name: 'Alert', props: loadRawComponents(db, sessionId)[0]!.props, slots: [] },
        JSON.stringify({
          tool: 'classify_prop',
          prop: 'tone',
          cdf_type: 'string',
          cdf_category: 'design',
          default_intent: intent,
        }),
        { reason: 'Preflight failed.', callId: 'components:alert:1' },
      );
      storeCDFComponents(db, sessionId, releaseHeldComponents(db, sessionId, [componentId]));
      expect(loadCDFComponents(db, sessionId)[0]!.entry.$properties.tone!.$default).toBe(expected);
    }
  });
});

describe('preview defaults from the space', () => {
  function previewWithSpaceDefault(
    tone: Record<string, unknown>,
    review?: (db: DatabaseSync, sessionId: string, componentId: string) => void,
  ) {
    const generated = generate(tone);
    const { db, sessionId, componentId } = generated;
    review?.(db, sessionId, componentId);
    db.prepare('INSERT OR IGNORE INTO components (session_id, component_id) VALUES (?, ?)').run(
      sessionId,
      'remote:alert',
    );
    replaceRemoteBindings(db, sessionId, [{ componentId, remoteComponentId: 'remote:alert', basis: 'name' }], []);
    const current = {
      id: 'alert',
      name: 'Alert',
      contentProperties: [],
      designProperties: ['tone'],
      slots: [],
      fullProperties: { tone: { type: 'Symbol', category: 'design' as const, required: false, default: 'warning' } },
    };
    seedDefaultsFromChangedItems(db, sessionId, [{ current, proposed: {} }]);
    return generated.tone();
  }

  it('keeps a cleared default empty', () => {
    expect(previewWithSpaceDefault({ default_intent: { action: 'clear' } })).not.toHaveProperty('$default');
  });

  it('keeps a default removed in review empty', () => {
    expect(
      previewWithSpaceDefault({}, (db, sessionId) => {
        const [component] = loadCDFComponents(db, sessionId);
        const { $default: _removed, ...tone } = component!.entry.$properties.tone!;
        storeCDFComponents(db, sessionId, [{ ...component!, entry: { ...component!.entry, $properties: { tone } } }]);
      }),
    ).not.toHaveProperty('$default');
  });

  it('fills a default the prop never had from the space', () => {
    expect(
      previewWithSpaceDefault({}, (db, sessionId, componentId) =>
        db
          .prepare(
            "UPDATE raw_props SET default_value = NULL WHERE session_id = ? AND component_id = ? AND name = 'tone'",
          )
          .run(sessionId, componentId),
      ),
    ).toMatchObject({ $default: 'warning' });
  });
});
