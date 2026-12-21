import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCDF, validateCDF, type CDFComponentEntry } from '@contentful/experience-design-system-types';
import {
  copyComponentFromCache,
  getOrCreateSession,
  loadCDFComponents,
  loadRawComponents,
  openPipelineDb,
  seedCDFFromPriorSession,
  storeCDFComponents,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { runOneGenerateComponent } from '../../src/orchestrators/run-generate-components-session/helpers/run-one-generate-component.js';
import type { AgentInvoker } from '../../src/agents/types/invoker.js';

vi.mock('../../src/agents/prompts/build-prompt.js', () => ({ buildPrompt: async () => 'Generate PromoCard' }));

const databases: DatabaseSync[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.useRealTimers();
});

const image = {
  $type: 'record',
  $category: 'content',
  $fields: { url: { $type: 'string', $required: true }, alt: { $type: 'string', $required: true } },
} as const;
const links = {
  $type: 'array',
  $category: 'content',
  $items: {
    $type: 'record',
    $fields: { label: { $type: 'string', $required: true }, href: { $type: 'string', $required: true } },
  },
} as const;

const imageCall = {
  tool: 'classify_prop',
  prop: 'image',
  cdf_type: 'record',
  cdf_category: 'content',
  required: false,
  fields: image.$fields,
  reason: 'Every field of the inline object is a string.',
};
const linksCall = {
  tool: 'classify_prop',
  prop: 'links',
  cdf_type: 'array',
  cdf_category: 'content',
  required: false,
  items: links.$items,
  reason: 'Each item is an object whose fields are all strings.',
};
const output = (...calls: object[]) => ({
  exitCode: 0,
  stdout: calls.map((call) => JSON.stringify(call)).join('\n'),
  stderr: '',
  timedOut: false,
});

const promoCardProps = [
  { name: 'image', type: '{ url: string; alt: string; }', required: false },
  { name: 'links', type: '{ label: string; href: string; }[]', required: false },
];

function seedSession(db: DatabaseSync) {
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  storeRawComponents(db, sessionId, [
    { name: 'PromoCard', source: 'src/PromoCard.tsx', framework: 'react', props: promoCardProps, slots: [] },
  ]);
  return sessionId;
}

const promoCardId = (db: DatabaseSync, sessionId: string) => loadRawComponents(db, sessionId)[0]!.component_id;

function setup(outputs: ReturnType<typeof output>[], db = openPipelineDb(':memory:')) {
  databases.push(db);
  const sessionId = seedSession(db);
  const component = loadRawComponents(db, sessionId)[0]!;
  const invoke = vi.fn<AgentInvoker['invoke']>();
  for (const result of outputs) invoke.mockResolvedValueOnce(result);
  const run = () =>
    runOneGenerateComponent(
      {
        db,
        sessionId,
        invoker: { invoke, checkAuth: async () => 'ok' },
        agent: 'codex',
        model: undefined,
        tokensInline: undefined,
        tokenMapInline: undefined,
        verbose: false,
        noCache: false,
        skillPathOverride: undefined,
        skillContentOverride: undefined,
        promptHash: 'example-prompt',
        existingContentfulEntities: undefined,
        spaceInventory: undefined,
        precomputedCachedIds: new Set(),
        allowedComponentNames: new Set(['PromoCard']),
        onProgress: () => {},
      },
      component,
      0,
      1,
    );
  return { db, sessionId, component, invoke, run };
}

const properties = (db: DatabaseSync, sessionId: string) => loadCDFComponents(db, sessionId)[0]!.entry.$properties;

describe('object props generated as Record and Array<Record>', () => {
  it('keeps every field of a scalar-only object prop as a Record', async () => {
    const { db, sessionId, run } = setup([output(imageCall, linksCall)]);
    const result = await run();

    expect(result.failed).toBe(false);
    expect(properties(db, sessionId)).toEqual({ image, links });
    expect(validateCDF(buildCDF(loadCDFComponents(db, sessionId), [])).valid).toBe(true);
  });

  it('drops the stored structure when a later classification excludes the prop', async () => {
    const { db, sessionId, component, run } = setup([output(imageCall, linksCall)]);
    await run();
    storeCDFComponents(db, sessionId, [
      {
        componentId: component.component_id,
        key: 'PromoCard',
        entry: { $type: 'component', $properties: { image: { $type: 'string', $category: 'content' }, links } },
      },
    ]);

    expect(properties(db, sessionId).image).toEqual({ $type: 'string', $category: 'content' });
  });

  it.each([
    ['media', 'content'],
    ['link', 'content'],
    ['richtext', 'design'],
  ])(
    'rejects cdf_type %s in category %s, which the target platform has no property type for',
    async (type, category) => {
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      const unsupported = output({ ...imageCall, cdf_type: type, cdf_category: category, fields: undefined });
      const { run } = setup([unsupported, unsupported]);
      const result = await run();

      expect(result).toMatchObject({ failed: true, failureKind: 'preflight' });
      expect(result.error).toMatch(new RegExp(`image.*${type}`));
    },
  );

  it.each([
    [imageCall, 'record'],
    [linksCall, 'array'],
  ])('rejects a %# design-category structure', async (call, type) => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const design = output({ ...call, cdf_category: 'design' });
    const { run } = setup([design, design]);
    const result = await run();

    expect(result).toMatchObject({ failed: true, failureKind: 'preflight' });
    expect(result.error).toMatch(new RegExp(`${call.prop}.*${type}.*content`));
  });

  it('still accepts content rich text', async () => {
    const { db, sessionId, run } = setup([
      output({ ...imageCall, cdf_type: 'richtext', fields: undefined }, linksCall),
    ]);
    expect((await run()).failed).toBe(false);
    expect(properties(db, sessionId).image).toEqual({ $type: 'richtext', $category: 'content' });
  });
});

describe('stored Record and Array<Record> structure', () => {
  const entry: CDFComponentEntry = { $type: 'component', $properties: { image, links } };

  function storedSession() {
    const db = openPipelineDb(':memory:');
    databases.push(db);
    const sessionId = seedSession(db);
    storeCDFComponents(db, sessionId, [{ componentId: promoCardId(db, sessionId), key: 'PromoCard', entry }]);
    return { db, sessionId };
  }

  it('round-trips through a saved review edit', () => {
    const { db, sessionId } = storedSession();
    expect(properties(db, sessionId)).toEqual({ image, links });
  });

  it('survives re-extraction that preserves classifications', () => {
    const { db, sessionId } = storedSession();
    storeRawComponents(db, sessionId, loadRawComponents(db, sessionId), { preserveCDF: true, preserveStatus: true });
    expect(properties(db, sessionId)).toEqual({ image, links });
  });

  it('is copied by the generation cache and by prior-session seeding', () => {
    const { db, sessionId } = storedSession();
    const raw = loadRawComponents(db, sessionId);
    const cached = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
    storeRawComponents(db, cached, raw);
    copyComponentFromCache(db, sessionId, cached, raw[0]!.component_id);
    const seeded = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
    storeRawComponents(db, seeded, raw);
    seedCDFFromPriorSession(db, seeded);
    db.prepare(`UPDATE raw_components SET status = 'generated' WHERE session_id = ?`).run(seeded);

    expect(properties(db, cached)).toEqual({ image, links });
    expect(properties(db, seeded)).toEqual({ image, links });
  });

  it('adds the structure column to a database created before it existed', () => {
    const directory = mkdtempSync(join(tmpdir(), 'structured-props-'));
    directories.push(directory);
    const path = join(directory, 'pipeline.db');
    openPipelineDb(path).close();
    const legacy = new DatabaseSync(path);
    legacy.exec('ALTER TABLE raw_props DROP COLUMN cdf_structure');
    legacy.close();

    const db = openPipelineDb(path);
    databases.push(db);
    const sessionId = seedSession(db);
    storeCDFComponents(db, sessionId, [{ componentId: promoCardId(db, sessionId), key: 'PromoCard', entry }]);
    expect(properties(db, sessionId)).toEqual({ image, links });
  });
});
