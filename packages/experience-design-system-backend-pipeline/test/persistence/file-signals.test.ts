import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import { fileSignalRows } from '../../src/persistence/src/session/repositories/file-signals.js';
import { captureSourceEvidence } from '../../src/steps/extraction/source-evidence/capture.js';
import { hashCaptureJson } from '../../src/steps/extraction/source-evidence/json-fragments.js';
import type { SourceCapture } from '../../src/steps/extraction/source-evidence/types.js';
import { encodeCapturedSource } from '../../src/steps/extraction/source-evidence/captured-source-producer/index.js';
import {
  beginCapturedSource,
  openCapturedSource,
} from '../../src/persistence/src/session/repositories/source-evidence-store/index.js';
import type { ExtractionDiagnostics } from '../../src/steps/extraction/src/candidates/types.js';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';

const databases: DatabaseSync[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const loadFileSignals = (db: DatabaseSync, sessionId: string) =>
  db
    .prepare(
      'SELECT path, signal_id, category, pointer FROM file_signals WHERE session_id = ? ORDER BY path, signal_id',
    )
    .all(sessionId)
    .map((row) => ({ path: row.path, signalId: row.signal_id, category: row.category, pointer: row.pointer }));

type Module = ExtractionDiagnostics['modules'][number];
const module = (fromPath: string, specifier: string, outcome: Module['outcome']): Module => ({
  fromPath,
  specifier,
  outcome,
  reason: null,
});
const stored = (pointer: string, ...value: Parameters<typeof module>) => ({ module: module(...value), pointer });

function diagnostics(modules: Module[]): ExtractionDiagnostics {
  return {
    schemaVersion: 1,
    projects: [],
    modules,
    references: [],
    coverage: 'partial',
    limits: {},
    used: {},
  } as unknown as ExtractionDiagnostics;
}

function project() {
  const directory = mkdtempSync(join(tmpdir(), 'file-signals-'));
  directories.push(directory);
  const surface = join(directory, 'Surface.tsx');
  const helper = join(directory, 'helper.ts');
  writeFileSync(surface, "import { helper } from './helper';\nexport const Surface = () => helper;\n");
  writeFileSync(helper, "import { missing } from './missing';\nexport const helper = missing;\n");
  return { directory, surface, helper };
}

async function extract(
  modules: Module[],
  options: {
    withSource?: boolean;
    resume?: { db: DatabaseSync; sessionId: string };
    files?: ReturnType<typeof project>;
    resolution?: SourceCapture['resolution'];
  } = {},
) {
  const files = options.files ?? project();
  const db = options.resume?.db ?? session.openPipelineDb(':memory:');
  if (!options.resume) databases.push(db);
  const sessionId =
    options.resume?.sessionId ??
    session.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  const stepId = session.createStep(db, sessionId, 'analyze extract', {});
  const component: RawComponentDefinition = {
    name: 'Surface',
    source: files.surface,
    framework: 'react',
    props: [],
    slots: [],
  };
  const captured = await captureSourceEvidence({
    projectRoot: files.directory,
    filePaths: [files.surface],
    components: [{ componentId: 'surface-id', name: 'Surface', sourcePath: files.surface }],
  });
  const { digest: _digest, ...unsealed } = captured;
  const original = { ...unsealed, resolution: [...unsealed.resolution, ...(options.resolution ?? [])] };
  const capture = options.resolution ? { ...original, digest: hashCaptureJson(original) } : captured;
  const writer = beginCapturedSource(db, { sessionId, extractionStepId: stepId, storageDirectory: files.directory });
  const descriptor = encodeCapturedSource(writer, {
    capture,
    observations: modules.length ? { modules } : {},
  });
  writer.publish(descriptor, (handle, capturedSource) =>
    session.writePreparedExtractionCompletion(db, {
      sessionId,
      stepId,
      components: [component],
      cycles: [],
      scannedFiles: [files.surface],
      extractionDiagnostics: diagnostics(modules),
      ...(options.withSource === false ? {} : { capturedSource }),
      outputs: {
        sessionId,
        sourceEnvelopeId: handle.envelopeId,
        sourceEnvelopeDigest: handle.digest,
        sourceExtractionStepId: String(handle.extractionStepId),
      },
    }),
  );
  return { db, sessionId, ...files };
}

describe('file signal rows', () => {
  it('maps each unsettled import and module outcome to its category and gives settled outcomes no row', () => {
    const rows = fileSignalRows(
      [
        { path: '/p/a.ts', outcome: 'unresolved', pointer: 'r1' },
        { path: '/p/a.ts', outcome: 'unreadable', pointer: 'r2' },
        { path: '/p/a.ts', outcome: 'budget-exhausted', pointer: 'r3' },
        { path: '/p/a.ts', outcome: 'cycle', pointer: 'r4' },
        { path: '/p/a.ts', outcome: 'unsupported', pointer: 'r8' },
        { path: '/p/a.ts', outcome: 'resolved', pointer: 'r5' },
        { path: '/p/a.ts', outcome: 'external', pointer: 'r6' },
        { path: '/p/a.ts', outcome: 'excluded', pointer: 'r7' },
      ],
      [
        stored('m1', '/p/b.ts', 'x', 'unresolved'),
        stored('m2', '/p/b.ts', 'y', 'unavailable'),
        stored('m3', '/p/b.ts', 'z', 'external'),
        stored('m4', '/p/b.ts', 'w', 'resolved'),
      ],
    );
    expect(rows.map(({ path, category, pointer }) => [path, category, pointer])).toEqual([
      ['/p/a.ts', 'import-unresolved', 'r1'],
      ['/p/a.ts', 'import-unreadable', 'r2'],
      ['/p/a.ts', 'import-budget-exhausted', 'r3'],
      ['/p/a.ts', 'import-cycle', 'r4'],
      ['/p/a.ts', 'import-unsupported', 'r8'],
      ['/p/b.ts', 'module-unresolved', 'm1'],
      ['/p/b.ts', 'module-unavailable', 'm2'],
    ]);
    expect(new Set(rows.map((row) => row.signalId)).size).toBe(rows.length);
    expect(rows.every((row) => /^[a-f0-9]{64}$/.test(row.signalId))).toBe(true);
  });

  it('rejects an outcome it does not know instead of dropping it', () => {
    expect(() => fileSignalRows([{ path: '/p/a.ts', outcome: 'constructor' as never, pointer: 'r1' }], [])).toThrow(
      'Unknown source outcome: constructor',
    );
    expect(() => fileSignalRows([], [stored('m1', '/p/a.ts', 'x', 'later' as never)])).toThrow(
      'Unknown source outcome: later',
    );
  });

  it('keys a virtual Vue script module by its real Vue file and points at the stored module outcome', () => {
    const [row] = fileSignalRows([], [stored('m1', '/p/Card.vue.source-evidence.ts', 'Prop@1:0', 'unavailable')]);
    expect(row).toMatchObject({ path: '/p/Card.vue', category: 'module-unavailable', pointer: 'm1' });
    const [plain] = fileSignalRows([], [stored('m2', '/p/other.source-evidence.ts', 'x', 'unresolved')]);
    expect(plain!.path).toBe('/p/other.source-evidence.ts');
  });

  it('gives the same signal id for the same category, path and pointer', () => {
    const once = fileSignalRows([{ path: '/p/a.ts', outcome: 'cycle', pointer: 'r1' }], []);
    const again = fileSignalRows([{ path: '/p/a.ts', outcome: 'cycle', pointer: 'r1' }], []);
    const other = fileSignalRows([{ path: '/p/b.ts', outcome: 'cycle', pointer: 'r1' }], []);
    expect(again[0]!.signalId).toBe(once[0]!.signalId);
    expect(other[0]!.signalId).not.toBe(once[0]!.signalId);
  });
});

describe('file signals at extraction completion', () => {
  it('stores an unresolved import on a file no component owns, pointing at its resolution record', async () => {
    const files = project();
    const { db, sessionId, helper, surface } = await extract([module(files.surface, 'react', 'unresolved')], {
      files,
    });
    const rows = loadFileSignals(db, sessionId);
    expect(rows.map(({ path, category }) => [path, category])).toEqual([
      [realpathSync(surface), 'module-unresolved'],
      [realpathSync(helper), 'import-unresolved'],
    ]);
    const imported = rows.find((row) => row.category === 'import-unresolved')!;
    expect(imported.pointer).toMatch(/^[a-f0-9]{64}$/);
  });

  it('points a module outcome at its stored record and keeps no copy in the diagnostics', async () => {
    const files = project();
    const outcome = module(files.surface, 'react', 'unresolved');
    const { db, sessionId } = await extract([outcome, module(files.surface, './helper', 'resolved')], { files });
    const row = loadFileSignals(db, sessionId).find((item) => item.category === 'module-unresolved')!;
    const opened = openCapturedSource(db, sessionId, undefined, { storageDirectory: files.directory });
    if (opened.readiness !== 'ready') throw new Error(opened.reason);
    try {
      expect(opened.authority.readBoundedRecord({ ref: String(row.pointer) })).toEqual(outcome);
    } finally {
      opened.authority.close();
    }
    const blob = db
      .prepare('SELECT payload_json FROM extraction_source_diagnostics WHERE session_id = ?')
      .get(sessionId);
    expect(JSON.parse(String(blob!.payload_json))).not.toHaveProperty('modules');
  });

  it('gives identical signal ids when the same source is extracted again', async () => {
    const first = await extract([]);
    const second = await extract([], { files: first });
    const ids = (run: typeof first) => loadFileSignals(run.db, run.sessionId).map((row) => row.signalId);
    expect(ids(first)).toHaveLength(1);
    expect(ids(second)).toEqual(ids(first));
  });

  it('fails the completion when an unsettled import names a file outside the capture', async () => {
    await expect(
      extract([], { resolution: [{ fromFileId: 'outside-capture', specifier: './gone', outcome: 'unresolved' }] }),
    ).rejects.toThrow('Captured resolution names a file outside the capture');
  });

  it('replaces earlier rows and writes none without a captured source', async () => {
    const first = await extract([module('/p/a.ts', 'x', 'unresolved')]);
    expect(loadFileSignals(first.db, first.sessionId)).toHaveLength(2);
    const second = await extract([module('/p/a.ts', 'x', 'unresolved')], { resume: first, withSource: false });
    expect(second.sessionId).toBe(first.sessionId);
    expect(loadFileSignals(first.db, first.sessionId)).toEqual([]);
  });
});
