import {
  compactExtractionResult,
  assertCompactExtractionResult,
} from '../../src/orchestrators/run-extract-and-compose-session/compact-types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as extraction from '../../src/orchestrators/run-extract-and-compose-session/run-extract-and-compose-session.js';
import type { RunExtractAndComposeSessionRequest } from '../../src/orchestrators/run-extract-and-compose-session/types.js';
import { discoverImportSource, releaseImportDiscovery } from '../../src/import-discovery/run.js';
import type { ImportDiscoveryHandle } from '../../src/import-discovery/types.js';
import {
  loadCDFComponents,
  loadRawComponents,
  openPipelineDb,
  type SourceEvidenceHandle,
} from '../../src/persistence/src/session/repositories/db.js';
import { openCapturedSource } from '../../src/persistence/src/session/repositories/source-evidence-store/reader.js';
import type { SavedSource } from '../helpers/captured-extraction.js';
import { evidenceWorkerCapacity } from '../../src/memory/evidence-worker-capacity.js';

type CompactResult = {
  sessionId: string;
  componentCount: number;
  scannedFileCount: number;
  compositionPhase: string;
  sourceEvidenceHandle: SourceEvidenceHandle | undefined;
};
const runCompact = (request: RunExtractAndComposeSessionRequest): Promise<CompactResult> =>
  Reflect.get(extraction, 'runCompactExtractAndComposeSession')(request);
let root: string;
let project: string;
let discoveryHandle: ImportDiscoveryHandle | undefined;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'compact-extraction-'));
  project = join(root, 'project');
  await mkdir(project);
  await mkdir(join(root, 'transport'));
  vi.stubEnv('EDS_PIPELINE_DB_PATH', join(root, 'pipeline.sqlite'));
  vi.stubEnv('DISABLE_ANALYTICS', '1');
  vi.stubEnv('TMPDIR', join(root, 'transport'));
  vi.stubEnv('EDS_IMPORT_PROFILE_DIR', join(root, 'profile'));
  await writeFile(
    join(project, 'Card.tsx'),
    'export function Card({ label }: { label: string }) { return <div>{label}</div>; }\n',
  );
});
afterEach(async () => {
  if (discoveryHandle) await releaseImportDiscovery(discoveryHandle);
  discoveryHandle = undefined;
  expect(evidenceWorkerCapacity.stats()).toMatchObject({ active: 0, waiting: 0, reservedBytes: 0 });
  expect(await readdir(join(root, 'transport'))).toEqual([]);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
const request = (): RunExtractAndComposeSessionRequest => ({
  projectPath: project,
  outDir: join(root, 'output'),
  filePaths: [join(project, 'Card.tsx')],
  promptOverrides: [],
});
async function discover() {
  const result = await discoverImportSource({ projectRoot: project });
  if (!result.ok) throw new Error('Fixture discovery failed');
  discoveryHandle = result.discoveryHandle;
  return discoveryHandle;
}
function saved(result: CompactResult) {
  const db = openPipelineDb();
  try {
    const managed = openCapturedSource(db, result.sessionId, result.sourceEvidenceHandle);
    let source: { readiness: 'ready'; envelope: SavedSource } | { readiness: 'unavailable'; reason: string };
    if (managed.readiness === 'ready') {
      try {
        source = {
          readiness: 'ready',
          envelope: managed.authority.codec.materialize({ ref: managed.authority.handle.rootRecordId }) as SavedSource,
        };
      } finally {
        managed.authority.close();
      }
    } else {
      source = managed;
    }
    return {
      source,
      raw: loadRawComponents(db, result.sessionId),
      cdf: loadCDFComponents(db, result.sessionId),
    };
  } finally {
    db.close();
  }
}

describe('compact extraction execution', () => {
  it('provides the compact producer without an in-process full producer', () => {
    expect('runExtractAndComposeSession' in extraction).toBe(false);
    expect('runCompactExtractAndComposeSession' in extraction).toBe(true);
  });

  it('publishes a managed descriptor through the normal compact route with the existing bounded handle', async () => {
    const result = await runCompact(request());
    const db = openPipelineDb();
    try {
      const row = db
        .prepare('SELECT payload_json FROM session_source_envelopes WHERE envelope_id=?')
        .get(result.sourceEvidenceHandle!.envelopeId);
      expect(JSON.parse(String(row!.payload_json))).toMatchObject({
        format: 'captured-source-records',
        version: 1,
        handle: { storageVersion: 1, sessionId: result.sessionId },
      });
      expect(Object.keys(result.sourceEvidenceHandle!).sort()).toEqual([
        'coverage',
        'digest',
        'envelopeId',
        'extractionStepId',
        'readiness',
      ]);
      const opened = openCapturedSource(db, result.sessionId, result.sourceEvidenceHandle);
      expect(opened.readiness).toBe('ready');
      if (opened.readiness === 'ready') opened.authority.close();
    } finally {
      db.close();
    }
  });

  it('stores DOM, accessibility, callback and ref inputs with the proofs extraction found', async () => {
    await writeFile(
      join(project, 'Card.tsx'),
      `import type { Ref } from 'react';
import { Link } from './Link';
export function Card({ label, className, ariaLabel, onDismiss, onSelect, panelRef }: {
  label: string;
  className?: string;
  ariaLabel?: string;
  onDismiss?: () => void;
  onSelect?: () => void;
  panelRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div ref={panelRef} className={className} aria-label={ariaLabel}>
      <Link onClick={onSelect}>{label}</Link>
      <button onClick={() => onDismiss?.()}>x</button>
    </div>
  );
}
`,
    );
    const [card] = saved(await runCompact(request())).raw;
    expect(card!.props.map((prop) => prop.name).sort()).toEqual([
      'ariaLabel',
      'className',
      'label',
      'onDismiss',
      'onSelect',
      'panelRef',
    ]);
    const proofs = Object.fromEntries(card!.props.map((prop) => [prop.name, prop.omissionProof?.kind ?? null]));
    expect(proofs).toMatchObject({ onDismiss: 'runtime-callback', onSelect: null, className: null, panelRef: null });
  });

  it('returns only compact counts and an authoritative complete handle while the parent stays responsive', async () => {
    let ticks = 0;
    const heartbeat = setInterval(() => ticks++, 5);
    let result: CompactResult;
    try {
      result = await runCompact(request());
    } finally {
      clearInterval(heartbeat);
    }
    expect(result.componentCount).toBe(1);
    expect(result.scannedFileCount).toBe(1);
    expect(result.compositionPhase).toBe('done');
    expect(Object.keys(result).sort()).toEqual([
      'componentCount',
      'compositionPhase',
      'scannedFileCount',
      'sessionId',
      'sourceEvidenceHandle',
      'warnings',
    ]);
    const stored = saved(result);
    expect(stored.raw).toHaveLength(result.componentCount);
    expect(stored.source.readiness).toBe('ready');
    expect(ticks).toBeGreaterThan(2);
    const spans = (
      await Promise.all(
        (await readdir(join(root, 'profile'))).map(async (file) =>
          (await readFile(join(root, 'profile', file), 'utf8'))
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line)),
        ),
      )
    ).flat();
    const childTasks = spans.filter((span) => span.type === 'span-start' && span.name === 'source-analysis.task');
    expect(childTasks).toHaveLength(1);
    expect(childTasks[0].attributes.task).toBe('extractAndComposeImport');
    expect(childTasks[0].pid).not.toBe(process.pid);
    expect(() => process.kill(childTasks[0].pid, 0)).toThrow();
    const dispatches = spans.filter((span) => span.type === 'span-start' && span.name === 'source-analysis.dispatch');
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0].pid).toBe(process.pid);
    const captures = spans.filter((span) => span.type === 'span-start' && span.name === 'source.capture');
    expect(captures).toHaveLength(1);
    expect(captures[0].pid).toBe(childTasks[0].pid);
  });

  it('survives a native abort of the actual extraction process and preserves the uncompleted session', async () => {
    let sessionId = '';
    await expect(
      runCompact({
        ...request(),
        onSessionCreated: async (id) => {
          sessionId = id;
          const spans = (
            await Promise.all(
              (await readdir(join(root, 'profile'))).map(async (file) =>
                (await readFile(join(root, 'profile', file), 'utf8'))
                  .trim()
                  .split('\n')
                  .map((line) => JSON.parse(line)),
              ),
            )
          ).flat();
          const owner = spans.find(
            (span) => span.name === 'source-analysis.task' && span.attributes.task === 'extractAndComposeImport',
          );
          expect(owner.pid).not.toBe(process.pid);
          process.kill(owner.pid, 'SIGABRT');
        },
      }),
    ).rejects.toMatchObject({
      code: 'SOURCE_ISOLATION_FAILURE',
      failure: { operation: 'extractAndComposeImport', reason: 'child-exit', signal: 'SIGABRT' },
    });
    expect(
      saved({
        sessionId,
        componentCount: 0,
        scannedFileCount: 0,
        compositionPhase: 'done',
        sourceEvidenceHandle: undefined,
      }).source.readiness,
    ).toBe('unavailable');
    expect((await runCompact(request())).componentCount).toBe(1);
  });

  it('joins cancellation during the session acknowledgment and retains the session without publication', async () => {
    const controller = new AbortController();
    let sessionId = '';
    await expect(
      runCompact({
        ...request(),
        signal: controller.signal,
        onSessionCreated: (id) => {
          sessionId = id;
          controller.abort();
          return new Promise<void>(() => {});
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(sessionId).not.toBe('');
    const db = openPipelineDb();
    try {
      expect(db.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId)).toBeDefined();
      expect(openCapturedSource(db, sessionId).readiness).toBe('unavailable');
      expect(db.prepare('SELECT id FROM steps WHERE session_id = ?').all(sessionId)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('preserves the original callback failure and refuses to continue publication', async () => {
    const error = new Error('Session consumer failed');
    let sessionId = '';
    await expect(
      runCompact({
        ...request(),
        onSessionCreated: (id) => {
          sessionId = id;
          throw error;
        },
      }),
    ).rejects.toBe(error);
    expect(
      saved({
        sessionId,
        sourceEvidenceHandle: undefined,
        componentCount: 0,
        scannedFileCount: 0,
        compositionPhase: 'done',
      }).source.readiness,
    ).toBe('unavailable');
  });

  it('retains the discovery outer-use lease across the callback barrier and releases only after join', async () => {
    const handle = await discover();
    let release!: Promise<void>;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let notify!: () => void;
    const notification = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const work = runCompact({
      ...request(),
      filePaths: undefined,
      discoveryHandle: handle,
      onSessionCreated: async () => {
        notify();
        release = releaseImportDiscovery(handle);
        await gate;
      },
    });
    await notification;
    let released = false;
    void release.then(() => {
      released = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(released).toBe(false);
    finish();
    expect((await work).componentCount).toBe(1);
    await release;
    discoveryHandle = undefined;
  });

  it('preserves explicit evidence overrides with handle-based discovery', async () => {
    const caller = join(project, 'Card.test.tsx');
    const text = "import { Card } from './Card'; export const Example = () => <Card label='example'/>;\n";
    await writeFile(caller, text);
    const result = await runCompact({
      ...request(),
      filePaths: undefined,
      discoveryHandle: await discover(),
      evidenceFilePaths: [caller],
    });
    expect(result.componentCount).toBe(1);
    const stored = saved(result).source;
    if (stored.readiness !== 'ready') throw new Error('Publication unavailable');
    expect(stored.envelope.capture.files).toContainEqual(
      expect.objectContaining({ canonicalPath: await realpath(caller), captured: { kind: 'full', text } }),
    );
  });

  it('cancels genuinely queued compact preparation before creating transport or a session', async () => {
    const held = await evidenceWorkerCapacity.acquire('preparation');
    const controller = new AbortController();
    const notified = vi.fn();
    const work = runCompact({ ...request(), signal: controller.signal, onSessionCreated: notified });
    try {
      await vi.waitFor(() => expect(evidenceWorkerCapacity.stats().waiting).toBe(1));
      controller.abort();
      await expect(work).rejects.toMatchObject({ name: 'AbortError' });
      expect(notified).not.toHaveBeenCalled();
      expect(await readdir(join(root, 'transport'))).toEqual([]);
    } finally {
      held.release();
    }
  });

  it('retains empty legacy input and rejects tampered discovery and oversized compatibility ingress', async () => {
    expect((await runCompact({ ...request(), filePaths: [] })).componentCount).toBe(0);
    const handle = await discover();
    await expect(
      runCompact({ ...request(), discoveryHandle: { ...handle, fileCount: handle.fileCount + 1 } }),
    ).rejects.toThrow('identity');
    await expect(runCompact({ ...request(), filePaths: ['x'.repeat(1000000)] })).rejects.toMatchObject({
      failure: { reason: 'request-too-large' },
    });
  });
});

it('bounds warning samples with explicit omission and truncation counts and rejects graph leakage', () => {
  const compact = compactExtractionResult({
    sessionId: 'fixture-session',
    components: [],
    scannedFileCount: 0,
    compositionPhase: 'done',
    sourceEvidenceHandle: {
      envelopeId: 'fixture-envelope',
      digest: 'a'.repeat(64),
      extractionStepId: 1,
      coverage: 'unavailable',
      readiness: 'ready',
    },
    warnings: Array.from({ length: 20 }, () => 'w'.repeat(1000)),
    compositionWarnings: ['short'],
    conflicts: [],
    sourceCallSiteEvidence: [],
    sourceCallSiteRejections: [],
  });
  expect(compact.warnings.extractionAndQuality).toEqual({
    totalCount: 20,
    samples: Array.from({ length: 8 }, () => 'w'.repeat(256)),
    omittedCount: 12,
    truncatedCount: 8,
  });
  expect(compact.warnings.composition).toEqual({
    totalCount: 1,
    samples: ['short'],
    omittedCount: 0,
    truncatedCount: 0,
  });
  expect(() => assertCompactExtractionResult({ ...compact, components: [] })).toThrow();
  expect(() => assertCompactExtractionResult({ ...compact, sessionId: 's'.repeat(1000000) })).toThrow();
  expect(() => assertCompactExtractionResult({ ...compact, componentCount: -1 })).toThrow();
});
