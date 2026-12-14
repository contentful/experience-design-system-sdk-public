import { describe, expect, it, vi } from 'vitest';
import type {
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
  noCache: false,
  ...overrides,
});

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
  ...overrides,
});

/** Default-success deps; each test overrides the one thing it is about. */
function makeDeps(overrides: Partial<ExtractionDeps> = {}, log: string[] = []): ExtractionDeps {
  const defaultSession: Session = async (req) => {
    log.push('extract:start');
    req.onProgress?.({ kind: 'extract', done: 3, total: 3, componentsSoFar: 3 });
    req.onProgress?.({ kind: 'composition', phase: 'agent:claude' });
    await req.onSessionCreated?.('sess-1');
    await req.onComponentsStored?.('sess-1');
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
      return '/proj/.contentful/.existing-entities.json';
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
    ...overrides,
  };
}

describe('runExtraction — the happy path', () => {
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
        existingEntitiesPath: '/proj/.contentful/.existing-entities.json',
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
  it('starts selection once the components are saved, not when the session is created, and while extraction is still running', async () => {
    // The entities fetch in makeDeps resolves at once. If selection started at session creation, it would read the
    // session before any component was saved, find none, and silently decide nothing: that is the bug this guards.
    // The orchestrator mock also holds the extraction promise open until selection has run, so selection starting
    // only after extract returned would hang this test.
    let selectionStarted: () => void = () => {};
    const selectionRan = new Promise<void>((resolve) => (selectionStarted = resolve));
    const log: string[] = [];
    const deps = makeDeps(
      {
        runSelection: vi.fn(async () => {
          log.push('selection');
          selectionStarted();
        }),
        runExtractAndComposeSession: vi.fn(async (req) => {
          await req.onSessionCreated?.('sess-1');
          // Extraction is still working: the components are not saved yet.
          await new Promise((resolve) => setTimeout(resolve, 20));
          log.push('components:saved');
          await req.onComponentsStored?.('sess-1');
          await selectionRan;
          log.push('extract:exit');
          return successResponse();
        }) as ExtractionDeps['runExtractAndComposeSession'],
      },
      log,
    );

    const result = await Promise.race([
      runExtraction(input(), () => {}, deps),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 2000)),
    ]);

    expect(result).not.toBe('hung');
    expect(log.indexOf('selection')).toBeGreaterThan(log.indexOf('components:saved'));
    expect(log.indexOf('selection')).toBeLessThan(log.indexOf('extract:exit'));
  });

  it('passes the cache setting to extraction and selection', async () => {
    const deps = makeDeps();
    await runExtraction(input({ noCache: true, promptOverrides: ['x=y'] }), () => {}, deps);
    expect(deps.runExtractAndComposeSession).toHaveBeenCalledWith(
      expect.objectContaining({ noCache: true, promptOverrides: ['x=y'] }),
    );
    expect(deps.runSelection).toHaveBeenCalledWith(expect.objectContaining({ noCache: true }));
  });
});

describe('runExtraction — failures', () => {
  it('reports no components found when the count is zero', async () => {
    const deps = makeDeps({
      runExtractAndComposeSession: vi.fn(async (req) => {
        await req.onSessionCreated?.('sess-1');
        return successResponse({ components: [] });
      }) as ExtractionDeps['runExtractAndComposeSession'],
    });
    const result = await runExtraction(input(), () => {}, deps);
    expect(result).toMatchObject({ ok: false, step: 'analyze extract' });
    expect(!result.ok && result.message).toContain('No components found in /proj.');
  });

  it('treats a failed entities fetch as unavailable and carries on', async () => {
    const deps = makeDeps({ fetchEntities: vi.fn().mockResolvedValue(null) });
    const result = await runExtraction(input(), () => {}, deps);
    expect(result.ok && result.extraction.existingEntitiesStatus).toBe('failed');
    expect(result.ok && result.extraction.existingEntitiesPath).toBeNull();
  });
});
