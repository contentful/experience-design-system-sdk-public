import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  runExtractAndComposeSessionCore,
  type ExtractionExecution,
} from '../../src/orchestrators/run-extract-and-compose-session/run-extract-and-compose-session-core.js';
import { runLocalExtractionOperation } from '../../src/source-analysis/extraction-operations.js';
import { captureComposeAndPublishExtractionSource } from '../../src/steps/extraction/source-evidence/capture-compose-and-publish.js';
import { openPipelineDb } from '../../src/persistence/src/session/repositories/db.js';
import { openCapturedSource } from '../../src/persistence/src/session/repositories/source-evidence-store/reader.js';

let directory: string;
let dbPath: string;
let file: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'managed-core-'));
  dbPath = join(directory, 'pipeline.sqlite');
  file = join(directory, 'Card.tsx');
  await writeFile(file, 'export function Card(props:{label:string}) { return <div>{props.label}</div>; }');
  await mkdir(join(directory, 'source-records'));
  vi.stubEnv('DISABLE_ANALYTICS', '1');
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});
function request() {
  return {
    projectPath: directory,
    filePaths: [file],
    outDir: join(directory, 'output'),
    noCache: true,
    promptOverrides: [],
  };
}
function execution(publish = vi.fn(captureComposeAndPublishExtractionSource)) {
  const operations: string[] = [];
  const configured: ExtractionExecution = {
    dbPath,
    resolveDiscovery: async () => {
      throw new Error('Unexpected discovery');
    },
    run: async (kind, input, options) => {
      operations.push(kind);
      if (kind !== 'extract' && kind !== 'storeExtraction') throw new Error(`Native operation forbidden: ${kind}`);
      return runLocalExtractionOperation(kind, input, options);
    },
    analytics: {
      bindSession: vi.fn(async (id) => id ?? ''),
      startSession: vi.fn(async () => {}),
      isChild: () => true,
      enrichResult: vi.fn(),
    },
  };
  return { configured: Object.assign(configured, { captureComposeAndPublish: publish }), operations, publish };
}

it('waits for session acknowledgment then publishes locally without native capture, composition or publication', async () => {
  const owner = execution();
  let announce!: () => void;
  const announced = new Promise<void>((resolve) => {
    announce = resolve;
  });
  let acknowledge!: () => void;
  const acknowledged = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  const progress = vi.fn();
  const work = runExtractAndComposeSessionCore(
    {
      ...request(),
      onProgress: progress,
      onSessionCreated: async () => {
        announce();
        await acknowledged;
      },
    },
    owner.configured,
  );
  await announced;
  expect(owner.publish).not.toHaveBeenCalled();
  expect(owner.operations).toEqual(['extract']);
  acknowledge();
  const result = await work;
  expect(owner.publish).toHaveBeenCalledOnce();
  expect(owner.operations).toEqual(['extract', 'storeExtraction']);
  expect(result.components).toHaveLength(1);
  expect(owner.configured.analytics.enrichResult).toHaveBeenCalledWith({ extracted_component_count: 1 });
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ kind: 'composition', phase: 'done' }));
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ kind: 'source', phase: 'complete' }));
  const db = openPipelineDb(dbPath);
  try {
    const opened = openCapturedSource(db, result.sessionId, result.sourceEvidenceHandle);
    expect(opened.readiness).toBe('ready');
    if (opened.readiness === 'ready') opened.authority.close();
    expect(db.prepare('SELECT status FROM steps WHERE session_id=?').all(result.sessionId)).toEqual([
      { status: 'complete' },
    ]);
  } finally {
    db.close();
  }
});

it('propagates local publication failure and leaves the extraction step pending', async () => {
  const failure = new Error('Publication failed');
  const owner = execution(
    vi.fn(async () => {
      throw failure;
    }),
  );
  let sessionId = '';
  await expect(
    runExtractAndComposeSessionCore(
      {
        ...request(),
        onSessionCreated: (id) => {
          sessionId = id;
        },
      },
      owner.configured,
    ),
  ).rejects.toBe(failure);
  expect(owner.publish).toHaveBeenCalledOnce();
  const db = openPipelineDb(dbPath);
  try {
    expect(db.prepare('SELECT status FROM steps WHERE session_id=?').all(sessionId)).toEqual([{ status: 'pending' }]);
    expect(db.prepare('SELECT envelope_id FROM session_source_envelopes WHERE session_id=?').all(sessionId)).toEqual(
      [],
    );
  } finally {
    db.close();
  }
});

it('cancels before managed finalization without publishing partial rows or source files', async () => {
  const controller = new AbortController();
  const owner = execution(
    vi.fn((db, input, options) =>
      captureComposeAndPublishExtractionSource(db, input, {
        ...options,
        storageDirectory: join(directory, 'source-records'),
        onProgress: (event) => {
          options?.onProgress?.(event);
          if (event.kind === 'source' && event.phase === 'publishing') controller.abort();
        },
      }),
    ),
  );
  let sessionId = '';
  await expect(
    runExtractAndComposeSessionCore(
      {
        ...request(),
        signal: controller.signal,
        onSessionCreated: (id) => {
          sessionId = id;
        },
      },
      owner.configured,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(owner.publish).toHaveBeenCalledOnce();
  const db = openPipelineDb(dbPath);
  try {
    expect(db.prepare('SELECT status FROM steps WHERE session_id=?').all(sessionId)).toEqual([{ status: 'pending' }]);
    expect(db.prepare('SELECT envelope_id FROM session_source_envelopes WHERE session_id=?').all(sessionId)).toEqual(
      [],
    );
  } finally {
    db.close();
  }
  expect(await readdir(join(directory, 'source-records'))).toEqual([]);
});
