import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RawComponentDefinition } from '../../../src/steps/extraction/src/types/component.js';

const prompts = vi.hoisted(() => [] as string[]);

vi.mock('../../../src/agents/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/agents/index.js')>();
  return {
    ...actual,
    createLocalCliAgentInvoker: () => ({
      invoke: async ({ prompt }: { prompt: string }) => {
        prompts.push(prompt);
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
      },
    }),
  };
});

import { extractReactComponents } from '../../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { runSelectionService } from '../../../src/steps/selection/src/services/run-selection-service.js';
import { runCdfGenerationService } from '../../../src/steps/generation/src/services/run-cdf-generation-service.js';
import {
  getOrCreateSession,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../../src/persistence/src/session/repositories/db.js';

let root: string;
let withEvidence: RawComponentDefinition;
let withoutEvidence: RawComponentDefinition;

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'prompt-component-evidence-')));
  const path = join(root, 'Card.tsx');
  writeFileSync(
    path,
    `export function Card({ title, tone = 'plain' }: { title: string; tone?: 'plain' | 'loud' }) {
      return <section className={tone}>{title}</section>;
    }`,
  );
  withEvidence = (await extractReactComponents([path])).components[0]!;
  const {
    componentFacts: _facts,
    sourceCandidates: _candidates,
    sourceCandidateSources: _sources,
    factSchemaVersion: _version,
    ...plain
  } = withEvidence;
  withoutEvidence = plain;
});

afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => prompts.splice(0));

describe('component evidence in prompts', () => {
  it('extracts a component that carries facts and candidates', () => {
    expect(withEvidence.componentFacts).toBeDefined();
    expect(withEvidence.sourceCandidates?.length).toBeGreaterThan(0);
  });

  it('builds the same selection prompt with or without component evidence', async () => {
    await runSelectionService({ components: [withEvidence], agent: 'claude' });
    await runSelectionService({ components: [withoutEvidence], agent: 'claude' });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toBe(prompts[1]);
    expect(prompts[0]).not.toContain('componentFacts');
    expect(prompts[0]).not.toContain('sourceCandidates');
  });

  it('builds the same generation prompt and cache key with or without component evidence', async () => {
    const keys: Array<[string, string]> = [];
    const entry = { name: withEvidence.name } as never;
    const onCacheLookup = (inputHash: string, promptHash: string) => {
      keys.push([inputHash, promptHash]);
      return entry;
    };
    await runCdfGenerationService({ components: [withEvidence], agent: 'claude', onCacheLookup });
    await runCdfGenerationService({ components: [withoutEvidence], agent: 'claude', onCacheLookup });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toEqual(keys[1]);
  });

  it('builds the same generation prompt and cache key for reloaded components with or without saved evidence', async () => {
    const db = openPipelineDb(join(root, 'pipeline.db'));
    const reloaded: RawComponentDefinition[] = [];
    try {
      for (const component of [withEvidence, withoutEvidence]) {
        const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
        storeRawComponents(db, sessionId, [component]);
        reloaded.push(loadRawComponents(db, sessionId)[0]!);
      }
    } finally {
      db.close();
    }
    expect(reloaded[0]!.sourceEvidenceReadStatus).toBe('available');
    expect(reloaded[0]!.factSchemaVersion).toBeDefined();
    expect(reloaded[1]!.sourceEvidenceReadStatus).toBe('unknown-legacy');
    const keys: Array<[string, string]> = [];
    const entry = { name: withEvidence.name } as never;
    const onCacheLookup = (inputHash: string, promptHash: string) => {
      keys.push([inputHash, promptHash]);
      return entry;
    };
    for (const component of reloaded)
      await runCdfGenerationService({ components: [component], agent: 'claude', onCacheLookup });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toEqual(keys[1]);
  });
});
