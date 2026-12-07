import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const trackEventMock = vi.fn().mockResolvedValue(undefined);
const flushAnalyticsMock = vi.fn().mockResolvedValue(undefined);

vi.mock('../../src/analytics/client/segment-client.js', () => ({
  trackEvent: (...args: unknown[]) => trackEventMock(...args),
  flushAnalytics: () => flushAnalyticsMock(),
  resetSegmentClientForTests: () => undefined,
}));
vi.mock('../../src/analytics/client/opt-out.js', () => ({
  analyticsEnabled: () => !process.env.DISABLE_ANALYTICS && Boolean(process.env.SEGMENT_WRITE_KEY),
  setPersistedAnalyticsDisabled: () => undefined,
  resetOptOutForTests: () => undefined,
}));
vi.mock('../../src/analytics/client/cli-info.js', () => ({
  setCliVersion: () => undefined,
  cliVersion: () => '2.23.0',
  resetCliVersionForTests: () => undefined,
}));

import { normalizeCommand } from '../../src/analytics/normalize.js';
import { getOsName } from '../../src/analytics/os.js';
import { ANALYTICS_SESSION_ENV, IMPORT_PIPELINE_ENV } from '../../src/analytics/constants.js';
import { resolveAnalyticsSessionId } from '../../src/analytics/session.js';
import {
  bindAnalyticsSession,
  bindAnalyticsSessionId,
  completeActiveCommand,
  failActiveCommand,
  noteCommandStart,
  resetAnalyticsStateForTests,
} from '../../src/analytics/tracker/index.js';

describe('analytics normalizeCommand', () => {
  it('maps commander chains to tracked command ids', () => {
    expect(normalizeCommand('apply')).toBe('apply_push');
    expect(normalizeCommand('analyze extract')).toBe('analyze_extract');
    expect(normalizeCommand('map tokens')).toBe('map_tokens');
  });

  it('returns undefined for untracked commands', () => {
    expect(normalizeCommand('setup')).toBeUndefined();
    expect(normalizeCommand('session list')).toBeUndefined();
  });
});

describe('analytics getOsName', () => {
  it('maps darwin to macOS', () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    expect(getOsName()).toBe('macOS');
    Object.defineProperty(process, 'platform', { value: original });
  });
});

describe('analytics session resolution', () => {
  afterEach(() => {
    delete process.env[ANALYTICS_SESSION_ENV];
  });

  it('prefers the pipeline parent session id from the environment', () => {
    process.env[ANALYTICS_SESSION_ENV] = 'import-session-a';
    expect(resolveAnalyticsSessionId('extract-session-b')).toBe('import-session-a');
  });

  it('falls back to an explicit session id', () => {
    expect(resolveAnalyticsSessionId('extract-session-b')).toBe('extract-session-b');
  });
});

describe('analytics tracker', () => {
  beforeEach(() => {
    resetAnalyticsStateForTests();
    trackEventMock.mockReset().mockResolvedValue(undefined);
    flushAnalyticsMock.mockReset().mockResolvedValue(undefined);
    delete process.env.DISABLE_ANALYTICS;
    delete process.env[IMPORT_PIPELINE_ENV];
    process.env.SEGMENT_WRITE_KEY = 'test-key';
  });

  afterEach(() => {
    delete process.env.SEGMENT_WRITE_KEY;
    delete process.env.DISABLE_ANALYTICS;
    delete process.env[IMPORT_PIPELINE_ENV];
    delete process.env[ANALYTICS_SESSION_ENV];
  });

  it('emits invoked then completed for a bound session', async () => {
    noteCommandStart('apply');
    await bindAnalyticsSession('bold-cliff-a3f2', { space_key: 'space-1' });
    await completeActiveCommand();

    expect(trackEventMock).toHaveBeenCalledTimes(2);
    expect(trackEventMock.mock.calls[0]).toEqual([
      'dsi_cli_command_invoked',
      {
        dsi_session_id: 'bold-cliff-a3f2',
        command: 'apply_push',
        space_key: 'space-1',
      },
      'bold-cliff-a3f2',
      { flush: true },
    ]);
    expect(trackEventMock.mock.calls[1][0]).toBe('dsi_cli_command_completed');
    expect(trackEventMock.mock.calls[1][1]).toEqual(expect.objectContaining({ outcome: 'ok', command: 'apply_push' }));
    expect(trackEventMock.mock.calls[1][3]).toEqual({ flush: true });
  });

  it('inherits the pipeline session id when binding', async () => {
    process.env[ANALYTICS_SESSION_ENV] = 'import-session-a';
    process.env[IMPORT_PIPELINE_ENV] = '1';
    noteCommandStart('analyze extract');
    const id = await bindAnalyticsSessionId('extract-session-b');
    expect(id).toBe('import-session-a');
    await completeActiveCommand();
    expect(trackEventMock.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ dsi_session_id: 'import-session-a', is_pipeline_step: true }),
    );
  });

  it('marks subprocess commands as pipeline steps', async () => {
    process.env[IMPORT_PIPELINE_ENV] = '1';
    noteCommandStart('generate components');
    await bindAnalyticsSession('import-session-a');
    await completeActiveCommand();
    expect(trackEventMock.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ is_pipeline_step: true, command: 'generate_components' }),
    );
  });

  it('emits failed with structured fields', async () => {
    noteCommandStart('apply');
    await bindAnalyticsSession('bold-cliff-a3f2');
    await failActiveCommand({ exit_code: 1, http_status_code: 422, error_name: 'ApiError' });

    expect(trackEventMock).toHaveBeenCalledTimes(2);
    expect(trackEventMock.mock.calls[1][0]).toBe('dsi_cli_command_failed');
    expect(trackEventMock.mock.calls[1][1]).toEqual(
      expect.objectContaining({
        outcome: 'error',
        exit_code: 1,
        http_status_code: 422,
        error_name: 'ApiError',
      }),
    );
  });

  it('does not emit terminal events before invoked', async () => {
    noteCommandStart('apply');
    await completeActiveCommand();
    expect(trackEventMock).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    'keeps compact extraction analytics in the active parent command (inherited=%s)',
    async (inherited) => {
      const { mkdtemp, rm } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const { runCompactExtractAndComposeSession } =
        await import('../../src/orchestrators/run-extract-and-compose-session/run-compact-extract-and-compose-session.js');
      const directory = await mkdtemp(join(tmpdir(), 'compact-analytics-'));
      const previous = process.env.EDS_PIPELINE_DB_PATH;
      process.env.EDS_PIPELINE_DB_PATH = join(directory, 'pipeline.sqlite');
      process.env.DISABLE_ANALYTICS = '1';
      if (inherited) process.env[ANALYTICS_SESSION_ENV] = 'inherited-session';
      try {
        noteCommandStart('import');
        const result = await runCompactExtractAndComposeSession({
          projectPath: directory,
          outDir: join(directory, 'output'),
          filePaths: [],
          promptOverrides: [],
          noCache: true,
        });
        await completeActiveCommand();
        const events = trackEventMock.mock.calls;
        expect(events.map(([name]) => name)).toEqual(
          inherited
            ? ['dsi_cli_command_invoked', 'dsi_cli_command_completed']
            : ['dsi_cli_command_invoked', 'dsi_cli_session_started', 'dsi_cli_command_completed'],
        );
        expect(events[0][1]).toMatchObject({
          command: 'import',
          dsi_session_id: inherited ? 'inherited-session' : result.sessionId,
        });
        expect(events.at(-1)![1]).toMatchObject({
          command: 'import',
          extracted_component_count: result.componentCount,
        });
      } finally {
        if (previous === undefined) delete process.env.EDS_PIPELINE_DB_PATH;
        else process.env.EDS_PIPELINE_DB_PATH = previous;
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});
