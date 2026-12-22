import { describe, expect, it, vi } from 'vitest';
import type {
  CompactExtractAndComposeSessionResponse,
  RunExtractAndComposeSessionRequest,
  RunExtractAndComposeSessionResponse,
} from '@contentful/experience-design-system-backend-pipeline';
import { runExtraction, type ExtractionDeps } from '../../../src/tui/import/steps/06-extraction/run.js';
import type { ExtractionInput } from '../../../src/tui/import/steps/06-extraction/types.js';

const input = (overrides: Partial<ExtractionInput> = {}): ExtractionInput => ({
  projectPath: '/proj',
  filePaths: ['/proj/src/a.tsx', '/proj/src/b.tsx', '/proj/src/c.tsx'],
  rawTokensPath: '/raw-tokens.json',
  credentials: { spaceId: 's', environmentId: 'e', cmaToken: 't', host: 'api.contentful.com' },
  agent: 'claude',
  promptOverrides: [],
  ...overrides,
});

const sourceEvidenceHandle: RunExtractAndComposeSessionResponse['sourceEvidenceHandle'] = {
  envelopeId: 'source-1',
  digest: 'a'.repeat(64),
  extractionStepId: 1,
  coverage: 'complete-within-declared-bound',
  readiness: 'ready',
};

type Session = (req: RunExtractAndComposeSessionRequest) => Promise<RunExtractAndComposeSessionResponse>;

const successResponse = (
  overrides: Partial<RunExtractAndComposeSessionResponse> = {},
): RunExtractAndComposeSessionResponse => ({
  sessionId: 'sess-1',
  compositionPhase: 'done',
  components: [
    { name: 'A', framework: 'react', source: 'a.tsx', props: [], slots: [] } as never,
    { name: 'B' } as never,
    { name: 'C' } as never,
  ],
  warnings: [],
  conflicts: [],
  compositionWarnings: [],
  scannedFileCount: 3,
  sourceCallSiteEvidence: [],
  sourceCallSiteRejections: [],
  sourceEvidenceHandle,
  ...overrides,
});

const compactResponse = (componentCount: number): CompactExtractAndComposeSessionResponse => ({
  sessionId: 'sess-1',
  componentCount,
  scannedFileCount: 3,
  compositionPhase: 'done',
  sourceEvidenceHandle,
  warnings: {
    extractionAndQuality: { totalCount: 0, samples: [], omittedCount: 0, truncatedCount: 0 },
    composition: { totalCount: 0, samples: [], omittedCount: 0, truncatedCount: 0 },
    conflictCount: 0,
  },
});

/** Default-success deps; each test overrides the one thing it is about. */
function makeDeps(overrides: Partial<ExtractionDeps> = {}, log: string[] = []): ExtractionDeps {
  const defaultSession: Session = async (req) => {
    log.push('extract:start');
    req.onProgress?.({ kind: 'extract', done: 3, total: 3, componentsSoFar: 3 });
    req.onProgress?.({ kind: 'composition', phase: 'agent:claude' });
    await req.onSessionCreated?.('sess-1');
    log.push('extract:session');
    req.onProgress?.({ kind: 'composition', phase: 'done' });
    log.push('extract:exit');
    return successResponse();
  };
  return {
    checkAgentAuth: vi.fn().mockResolvedValue('authenticated'),
    fetchEntities: vi.fn(async () => {
      log.push('entities:start');
      log.push('entities:done');
      return {
        ok: true as const,
        durationMs: 5,
        entities: { components: [], tokens: [] },
      };
    }),
    runExtractAndComposeSession: vi.fn(defaultSession) as ExtractionDeps['runExtractAndComposeSession'],
    runGenerateTokensSession: vi.fn(async () => {
      log.push('tokens:start');
      return {
        tokensPath: '/proj/.contentful/tokens.json',
        tokenSessionId: 'tok-1',
        tokenCount: 12,
        warnings: [],
      };
    }) as ExtractionDeps['runGenerateTokensSession'],
    runSelection: vi.fn(async () => {
      log.push('selection');
    }),
    storeRemoteEntities: vi.fn(),
    ...overrides,
  };
}

describe('runExtraction — the happy path', () => {
  it('stores the fetched space in the extracted session', async () => {
    const entities = { components: [{ sys: { id: 'card' } }, { sys: { id: 'hero' } }], tokens: [] };
    const deps = makeDeps({
      fetchEntities: vi.fn(async () => ({
        ok: true as const,
        durationMs: 5,
        entities,
      })) as unknown as ExtractionDeps['fetchEntities'],
    });
    await runExtraction(input(), () => {}, deps);
    expect(deps.storeRemoteEntities).toHaveBeenCalledWith('sess-1', entities);
  });

  it('hands the wizard everything it needs to start at the scope gate', async () => {
    const result = await runExtraction(input(), () => {}, makeDeps());

    expect(result).toEqual({
      ok: true,
      extraction: {
        sessionId: 'sess-1',
        outDir: '/proj/.contentful',
        tokensPath: '/proj/.contentful/tokens.json',
        tokenSessionId: 'tok-1',
        tokenCount: 12,
        existingEntitiesStatus: 'complete',
        compositionPhase: 'done',
      },
      diagnostics: {
        imported: expect.objectContaining({
          files: expect.objectContaining({ count: 3 }),
          components: expect.objectContaining({ count: 3 }),
        }),
      },
    });
  });
});

describe('runExtraction — ordering', () => {
  it('starts selection once extraction has returned, not when the session is created', async () => {
    const log: string[] = [];
    const deps = makeDeps(
      {
        runSelection: vi.fn(async () => {
          log.push('selection');
        }),
        runExtractAndComposeSession: vi.fn(async (req) => {
          await req.onSessionCreated?.('sess-1');
          await new Promise((resolve) => setTimeout(resolve, 20));
          log.push('extract:exit');
          return successResponse();
        }) as ExtractionDeps['runExtractAndComposeSession'],
      },
      log,
    );

    await runExtraction(input(), () => {}, deps);

    expect(log.indexOf('selection')).toBeGreaterThan(log.indexOf('extract:exit'));
  });

  it('passes the prompt overrides to extraction', async () => {
    const deps = makeDeps();
    await runExtraction(input({ promptOverrides: ['x=y'] }), () => {}, deps);
    expect(deps.runExtractAndComposeSession).toHaveBeenCalledWith(
      expect.objectContaining({ promptOverrides: ['x=y'] }),
    );
  });
});

describe('runExtraction — failures', () => {
  it('reports no components found and skips selection when the compact count is zero', async () => {
    const deps = makeDeps({
      runExtractAndComposeSession: vi.fn(async (req: RunExtractAndComposeSessionRequest) => {
        await req.onSessionCreated?.('sess-1');
        return compactResponse(0);
      }),
    });
    const result = await runExtraction(input(), () => {}, deps);
    expect(result).toMatchObject({ ok: false, step: 'analyze extract' });
    expect(!result.ok && result.message).toContain('No components found in /proj.');
    expect(deps.runSelection).not.toHaveBeenCalled();
  });

  it('treats a failed entities fetch as unavailable and carries on, keeping why it failed', async () => {
    const failure = {
      ok: false as const,
      durationMs: 8_790,
      stage: 'design tokens' as const,
      error: '404 Not Found: The resource could not be found.',
      status: 404,
      requestId: 'req-123',
    };
    const deps = makeDeps({ fetchEntities: vi.fn().mockResolvedValue(failure) });
    const result = await runExtraction(input(), () => {}, deps);
    expect(result.ok && result.extraction.existingEntitiesStatus).toBe('failed');
    expect(result.ok && result.diagnostics?.existingEntities).toEqual(failure);
  });

  it('stores no space when the entities fetch fails', async () => {
    const deps = makeDeps({
      fetchEntities: vi.fn().mockResolvedValue({ ok: false, durationMs: 1, stage: 'client', error: 'offline' }),
    });
    await runExtraction(input(), () => {}, deps);
    expect(deps.storeRemoteEntities).not.toHaveBeenCalled();
  });

  it('carries on without the space, keeping why, when the space cannot be stored', async () => {
    const deps = makeDeps({
      fetchEntities: vi.fn(async () => ({
        ok: true as const,
        durationMs: 5,
        entities: { components: [{ sys: { id: 'card' } }], tokens: [{ type: 'DTCG.Color' }] },
      })) as unknown as ExtractionDeps['fetchEntities'],
      storeRemoteEntities: vi.fn(() => {
        throw new Error('UNIQUE constraint failed: remote_props.prop_id');
      }),
    });
    const result = await runExtraction(input(), () => {}, deps);
    expect(result.ok && result.extraction.existingEntitiesStatus).toBe('failed');
    expect(result.ok && result.diagnostics?.existingEntities).toEqual({
      ok: false,
      durationMs: 0,
      stage: 'store',
      error: 'UNIQUE constraint failed: remote_props.prop_id',
    });
    expect(result.ok && result.diagnostics?.imported).not.toHaveProperty('space');
  });

  it('keeps no entities failure when the fetch succeeds', async () => {
    const result = await runExtraction(input(), () => {}, makeDeps());
    expect(result.ok && result.extraction.existingEntitiesStatus).toBe('complete');
    expect(result.ok && result.diagnostics).not.toHaveProperty('existingEntities');
  });
});
