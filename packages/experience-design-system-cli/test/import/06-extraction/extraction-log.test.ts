import { describe, expect, it } from 'vitest';
import { extractionLog } from '../../../src/tui/import/steps/06-extraction/log.js';
import type { ExtractionInput } from '../../../src/tui/import/steps/06-extraction/types.js';

describe('the Extraction debug log', () => {
  // Extraction is given the credentials, and its failures come from the agent and the API, which can echo what they were
  // sent. What must hold is that the log does not carry the CMA token at all (the Credentials log has the credentials),
  // and that a failure message is scrubbed of it.
  it('leaves the CMA token out, and out of a failure message that echoes it', () => {
    const token = 'CFPAT-s3cr3t/abc+def=';
    const input: ExtractionInput = {
      projectPath: '/proj',
      filePaths: ['/proj/a.tsx', '/proj/b.tsx'],
      rawTokensPath: '/proj/tokens.json',
      credentials: { spaceId: 'space1', environmentId: 'master', cmaToken: token, host: 'api.contentful.com' },
      agent: 'claude',
      promptOverrides: [],
      noCache: false,
    };

    const { summary, data, status } = extractionLog({
      input,
      result: {
        ok: false,
        step: 'selection agent',
        message: `401 Unauthorized for ${token} (url: /spaces?access_token=${encodeURIComponent(token)})`,
      },
      rows: [],
    });

    const written = JSON.stringify({ summary, data });
    expect(written).not.toContain(token);
    expect(written).not.toContain(encodeURIComponent(token));
    expect(data).not.toHaveProperty('cma_token');
    // The failure is still explained: which step, and what it said.
    expect(status).toBe('error');
    expect(data).toMatchObject({
      failed_step: 'selection agent',
      error: expect.stringContaining('401 Unauthorized for [redacted]'),
    });
    expect(summary.join('\n')).toContain('Result: failed at selection agent: 401 Unauthorized for [redacted]');
  });

  // A selection that was asked about every component and decided none of them used to look the same as one that worked.
  it('says when the selection agent was asked about components and gave no decisions back', () => {
    const { summary, data } = extractionLog({
      input: {
        projectPath: '/proj',
        filePaths: [],
        rawTokensPath: '',
        credentials: null,
        agent: 'claude',
        promptOverrides: [],
        noCache: true,
      },
      result: {
        ok: true,
        extraction: {
          sessionId: 's1',
          outDir: '/proj/.contentful',
          tokensPath: '',
          tokenSessionId: null,
          tokenCount: 0,
          existingEntitiesPath: null,
          existingEntitiesStatus: 'idle',
          compositionPhase: 'done',
        },
        diagnostics: {
          selection: {
            components: 188,
            cached: 0,
            asked: 188,
            prompt_chars: 640_000,
            exit_code: 0,
            stdout_chars: 18,
            stderr_chars: 0,
            tool_calls: 0,
            warnings: ['no tool calls found in the output'],
          },
        },
      },
      rows: [],
    });

    const written = summary.join('\n');
    expect(written).toContain('asked about 188 of 188 components');
    expect(written).toContain('0 tool calls read from 18 characters of output (no decisions)');
    expect(written).toContain('could not read: no tool calls found in the output');
    expect(data).toMatchObject({ selection: { asked: 188, tool_calls: 0 } });
  });

  it('keeps the import breakdown in the debug data, out of the summary', () => {
    const { summary, data } = extractionLog({
      input: {
        projectPath: '/proj',
        filePaths: [],
        rawTokensPath: '',
        credentials: null,
        agent: 'claude',
        promptOverrides: [],
        noCache: true,
      },
      result: {
        ok: true,
        extraction: {
          sessionId: 's1',
          outDir: '/proj/.contentful',
          tokensPath: '',
          tokenSessionId: null,
          tokenCount: 0,
          existingEntitiesPath: null,
          existingEntitiesStatus: 'complete',
          compositionPhase: 'done',
        },
        diagnostics: {
          imported: {
            files: { count: 2, bytes: 3_412, unreadable: 0, by_extension: { '.tsx': { files: 2, bytes: 3_412 } } },
            components: {
              count: 1,
              source_chars: 3_000,
              props: 7,
              slots: 1,
              max_props: 7,
              by_framework: { react: 1 },
              props_by_category: { design: 3, content: 2, none: 2 },
              props_by_type: { string: 3, 'literal union': 2, function: 2 },
            },
            space: {
              file_bytes: 412_000,
              components: 120,
              tokens: 5_000,
              tokens_by_type: { color: 3_500, dimension: 1_500 },
            },
          },
        },
      },
      rows: [],
    });

    expect(summary.join('\n')).not.toContain('Imported');
    expect(data).toMatchObject({ imported: { space: { tokens: 5_000 } } });
  });

  describe('when the existing entities could not be fetched', () => {
    const token = 'CFPAT-s3cr3t/abc+def=';
    const logFor = (
      existingEntities?: Parameters<typeof extractionLog>[0] extends { result: infer R }
        ? R extends { ok: true; diagnostics?: infer D }
          ? D extends { existingEntities?: infer E }
            ? E
            : never
          : never
        : never,
    ) =>
      extractionLog({
        input: {
          projectPath: '/proj',
          filePaths: [],
          rawTokensPath: '',
          credentials: { spaceId: 'space1', environmentId: 'master', cmaToken: token, host: 'api.example.com' },
          agent: 'codex',
          promptOverrides: [],
          noCache: true,
        },
        result: {
          ok: true,
          extraction: {
            sessionId: 's1',
            outDir: '/proj/.contentful',
            tokensPath: '',
            tokenSessionId: null,
            tokenCount: 0,
            existingEntitiesPath: null,
            existingEntitiesStatus: existingEntities ? 'failed' : 'complete',
            compositionPhase: 'done',
          },
          diagnostics: existingEntities ? { existingEntities } : {},
        },
        rows: [],
      });

    it('says which request failed, how the API answered and its request id, without the token', () => {
      const { summary, data } = logFor({
        ok: false,
        durationMs: 8_790,
        stage: 'design tokens',
        error: `404 Not Found: no space for ${token}`,
        status: 404,
        statusText: 'Not Found',
        errorName: 'NotFound',
        apiMessage: `no space for ${token}`,
        requestId: 'req-123',
        method: 'GET',
        path: '/spaces/space1/environments/master/design_tokens',
      });

      const written = summary.join('\n');
      expect(written).toContain(
        '  Fetching design tokens failed after 8.8s: 404 Not Found (NotFound): no space for [redacted]',
      );
      expect(written).toContain('  Request: GET /spaces/space1/environments/master/design_tokens · request id req-123');
      expect(data).toMatchObject({
        existing_entities_status: 'failed',
        existing_entities_failure: {
          stage: 'design tokens',
          duration_ms: 8_790,
          status: 404,
          error_name: 'NotFound',
          request_id: 'req-123',
        },
      });
      expect(JSON.stringify({ summary, data })).not.toContain(token);
    });

    it('names the network error when no response came back', () => {
      const { summary } = logFor({
        ok: false,
        durationMs: 210,
        stage: 'components',
        error: 'getaddrinfo ENOTFOUND api.example.com',
        code: 'ENOTFOUND',
      });

      expect(summary.join('\n')).toContain(
        '  Fetching components failed after 0.2s: getaddrinfo ENOTFOUND api.example.com',
      );
    });

    it('adds nothing when the fetch worked', () => {
      const { summary, data } = logFor(undefined);

      expect(summary).toContain('Existing entities: complete');
      expect(summary.join('\n')).not.toContain('failed after');
      expect(data).not.toHaveProperty('existing_entities_failure');
    });
  });
});
