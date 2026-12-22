import { mkdirSync, mkdtempSync, realpathSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as publication from '../../../../../src/steps/extraction/source-evidence/capture-compose-and-publish.js';
import * as records from '../../../../../src/steps/extraction/source-evidence/capture-records.js';
import * as recordedBindings from '../../../../../src/steps/extraction/source-evidence/recorded-capture-bindings.js';
import { CapturedSourceWriter } from '../../../../../src/persistence/src/session/repositories/source-evidence-store/writer.js';
import {
  CapturedSourceReader,
  openCapturedSource,
} from '../../../../../src/persistence/src/session/repositories/source-evidence-store/reader.js';
import { requiredField } from '../../../../../src/persistence/src/session/repositories/source-evidence-store/source-lookup.js';
import * as session from '../../../../../src/persistence/src/session/repositories/db.js';
import { deriveComponentId } from '../../../../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { extractReactComponents } from '../../../../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { RawComponentDefinition } from '../../../../../src/steps/extraction/src/types/component.js';

vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  return {
    ...actual,
    randomUUID: (...args: Parameters<typeof actual.randomUUID>) => {
      const caller = new Error().stack?.split('\n')[2] ?? '';
      if (caller.includes('captureSourceEvidenceCore')) return '00000000-0000-4000-8000-000000000001';
      if (caller.includes('new CapturedSourceWriter')) return '00000000-0000-4000-8000-000000000002';
      return actual.randomUUID(...args);
    },
  };
});
vi.mock('../../../../../src/source-analysis/run.js', () => ({
  runSourceAnalysis: vi.fn(() => {
    throw new Error('Nested source dispatch is forbidden');
  }),
}));

let fixtureRoot: string;
let extraction: Awaited<ReturnType<typeof extractReactComponents>>;
let filePaths: string[];
let evidenceFilePaths: string[];
const cleanups: Array<() => void> = [];
beforeAll(async () => {
  fixtureRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'publication-source-')));
  mkdirSync(join(fixtureRoot, 'Surface'));
  mkdirSync(join(fixtureRoot, 'Child'));
  const surface = join(fixtureRoot, 'Surface', 'View.tsx');
  const child = join(fixtureRoot, 'Child', 'View.tsx');
  const caller = join(fixtureRoot, 'Caller.tsx');
  writeFileSync(
    surface,
    "import {Child} from '../Child/View'; export function Surface(props:{label:string}) { return <section><Child label={props.label}/></section>; }",
  );
  writeFileSync(child, 'export function Child(props:{label:string}) { return <span>{props.label}</span>; }');
  writeFileSync(
    caller,
    "import {Surface} from './Surface/View'; export const Caller = () => <Surface label='sample'/>;",
  );
  writeFileSync(join(fixtureRoot, 'tsconfig.json'), JSON.stringify({ compilerOptions: { jsx: 'preserve' } }));
  const doc = join(fixtureRoot, 'Surface', 'AGENTS.md');
  const manifest = join(fixtureRoot, 'Surface', 'component.manifest.json');
  writeFileSync(doc, 'Children include **`Child`**.\n');
  writeFileSync(
    manifest,
    JSON.stringify({
      component: { name: 'surface' },
      variantsMeta: {
        componentPropertyDefinitions: { content: { type: 'SLOT', preferredValues: [{ name: 'child' }] } },
      },
    }),
  );
  filePaths = [surface, child, caller];
  evidenceFilePaths = [doc, manifest];
  extraction = await extractReactComponents(filePaths, undefined, { projectRoot: fixtureRoot, evidenceFilePaths });
  expect(extraction.components.map((component) => component.name)).toEqual(
    expect.arrayContaining(['Surface', 'Child', 'Caller']),
  );
  expect(
    extraction.components.find((component) => component.name === 'Surface')!.componentFacts!.sourceObservations!
      .referenceIndex!.references.length,
  ).toBeGreaterThan(0);
});
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(100000);
  vi.spyOn(Date.prototype, 'toISOString').mockReturnValue('2026-01-01T00:00:00.000Z');
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));

function setup(components: RawComponentDefinition[] = structuredClone(extraction.components)) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'publication-session-')));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const db = session.openPipelineDb(join(directory, 'fixture.sqlite'));
  const { sessionId } = session.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const stepId = session.createStep(db, sessionId, 'analyze extract', {});
  session.storeRawComponents(db, sessionId, components, { extractionDiagnostics: extraction.extractionDiagnostics });
  db.prepare(
    "UPDATE raw_components SET status='rejected',reject_reason='editor choice',description='saved description' WHERE session_id=?",
  ).run(sessionId);
  const owner = components.find((component) => component.name === 'Surface')!;
  const ownerId = deriveComponentId(owner.name, owner.source);
  db.prepare(
    'INSERT INTO raw_prop_token_paths(session_id,component_id,prop_name,source,position,path) VALUES(?,?,?,?,?,?)',
  ).run(sessionId, ownerId, 'label', 'review', 0, 'color.example');
  const context = {
    directory,
    db,
    input: {
      sessionId,
      stepId,
      components,
      captureRequest: {
        projectRoot: fixtureRoot,
        filePaths,
        evidenceFilePaths,
        inventory: extraction.sourceInventory,
        compilerSources: extraction.compilerSources,
        components: components.map((component) => ({
          componentId: deriveComponentId(component.name, component.source),
          name: component.name,
          sourcePath: component.sourcePath,
        })),
      },
      scannedFiles: filePaths.map((path) => relative(fixtureRoot, path)),
      extractionDiagnostics: extraction.extractionDiagnostics,
    },
    options: { storageDirectory: join(directory, 'artifacts') },
  };
  cleanups.push(() => context.db.close());
  return context;
}
const preservedTables = [
  'sessions',
  'steps',
  'raw_components',
  'raw_component_source_evidence',
  'raw_props',
  'raw_prop_token_paths',
  'extraction_source_diagnostics',
  'slot_cycles',
  'scanned_files',
];
function snapshot(db: DatabaseSync, tables = preservedTables) {
  return Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
}
function assertUnpublished(context: ReturnType<typeof setup>, before: ReturnType<typeof snapshot>) {
  expect(context.db.isTransaction).toBe(false);
  expect(snapshot(context.db)).toEqual(before);
  expect(context.db.prepare('SELECT count(*) AS count FROM session_source_envelopes').get()!.count).toBe(0);
  expect(context.db.prepare('SELECT count(*) AS count FROM session_captured_source_roots').get()!.count).toBe(0);
  expect(readdirSync(context.options.storageDirectory)).toEqual([]);
}

describe('captured source composition and atomic publication', () => {
  it('exposes one detached local capture-composition-publication operation', () => {
    expect(publication.captureComposeAndPublishExtractionSource).toBeTypeOf('function');
  });

  it('indexes unsettled component signals by id with pointers to their captured bodies', async () => {
    const first = setup();
    const result = await publication.captureComposeAndPublishExtractionSource(first.db, first.input, first.options);
    const rows = first.db
      .prepare('SELECT * FROM component_signals WHERE session_id=? ORDER BY component_id, signal_id')
      .all(first.input.sessionId)
      .map((row) => ({ ...row }));
    expect(rows.length).toBeGreaterThan(0);
    const ids = new Map(
      first.input.components.map((component) => [deriveComponentId(component.name, component.source), component.name]),
    );
    const opened = openCapturedSource(first.db, first.input.sessionId, result.sourceEvidenceHandle, first.options);
    if (opened.readiness !== 'ready') throw new Error(opened.reason);
    try {
      for (const row of rows) {
        expect(ids.has(String(row.component_id))).toBe(true);
        if (row.pointer === null) {
          expect(row.category).toBe('caller-unknown');
          continue;
        }
        const body = opened.authority.readBoundedRecord({ ref: String(row.pointer) }) as Record<string, unknown>;
        expect(body).not.toHaveProperty('reason');
        expect(body).not.toHaveProperty('reasons');
        expect(body).not.toHaveProperty('omissions');
        expect(body).not.toHaveProperty('coverage');
        if (row.category === 'rejected-call') expect(body).toMatchObject({ kind: 'jsx' });
        if (row.category === 'caller-unknown')
          expect(body).toMatchObject({ semantics: 'lexical-reference-observations' });
        if (row.category === 'composition-conflict') expect(body.parent).toBe(ids.get(String(row.component_id)));
        if (row.subject_id !== null) expect(row.subject_name).toBeNull();
      }
    } finally {
      opened.authority.close();
    }
    const second = setup();
    await publication.captureComposeAndPublishExtractionSource(second.db, second.input, second.options);
    expect(
      second.db
        .prepare('SELECT component_id, signal_id, pointer FROM component_signals ORDER BY component_id, signal_id')
        .all()
        .map((row) => ({ ...row })),
    ).toEqual(rows.map(({ component_id, signal_id, pointer }) => ({ component_id, signal_id, pointer })));
  });

  it('reopens the real managed source and replays original captured bytes after live source deletion', async () => {
    const context = setup();
    const result = await publication.captureComposeAndPublishExtractionSource(
      context.db,
      context.input,
      context.options,
    );
    const renamed = filePaths.map((path) => ({ path, retained: path + '.retained' }));
    for (const file of renamed) renameSync(file.path, file.retained);
    try {
      context.db.close();
      context.db = session.openPipelineDb(join(context.directory, 'fixture.sqlite'));
      const opened = openCapturedSource(
        context.db,
        context.input.sessionId,
        result.sourceEvidenceHandle,
        context.options,
      );
      expect(opened.readiness).toBe('ready');
      if (opened.readiness !== 'ready') throw new Error(opened.reason);
      try {
        expect(opened.authority.pageFiles().total).toBeGreaterThanOrEqual(filePaths.length);
        const file = opened.authority.pageFiles().entries.find((file) => file.canonicalPath === filePaths[0])!;
        expect(
          opened.authority
            .readFileChunks(file)
            .entries.map((entry) => entry.text)
            .join(''),
        ).toContain('export function Surface');
        const captureId = requiredField(opened.authority.codec, opened.authority.capture, 'captureId');
        expect(opened.authority.codec.materialize(captureId)).toBe('capture-00000000-0000-4000-8000-000000000001');
      } finally {
        opened.authority.close();
      }
    } finally {
      for (const file of renamed) renameSync(file.retained, file.path);
    }
  });

  it('settles every producer binding and one-file text lease before seal without nested source dispatch', async () => {
    const context = setup();
    const capture = vi.spyOn(records, 'captureSourceEvidenceRecords');
    const originalOpen = CapturedSourceWriter.prototype.openStagedText;
    const originalFinalize = CapturedSourceWriter.prototype.finalize;
    const originalBindings = recordedBindings.createRecordedExtractionBindings;
    let active = 0,
      maximum = 0,
      sealed = false;
    let bindings: ReturnType<typeof originalBindings> | undefined;
    vi.spyOn(recordedBindings, 'createRecordedExtractionBindings').mockImplementation((...args) => {
      bindings = originalBindings(...args);
      return bindings;
    });
    vi.spyOn(CapturedSourceWriter.prototype, 'openStagedText').mockImplementation(function (
      this: CapturedSourceWriter,
      ...args
    ) {
      expect(sealed).toBe(false);
      const lease = originalOpen.apply(this, args);
      maximum = Math.max(maximum, ++active);
      let closed = false;
      return {
        ...lease,
        page: (...args) => lease.page(...args),
        readAll: (...args) => lease.readAll(...args),
        close() {
          if (!closed) {
            closed = true;
            active--;
          }
          lease.close();
        },
      };
    });
    vi.spyOn(CapturedSourceWriter.prototype, 'finalize').mockImplementation(function (
      this: CapturedSourceWriter,
      ...args
    ) {
      expect(active).toBe(0);
      expect(() => bindings!.candidate.captured.get(filePaths[0]!)).toThrow();
      sealed = true;
      return originalFinalize.apply(this, args);
    });
    await publication.captureComposeAndPublishExtractionSource(context.db, context.input, context.options);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(active).toBe(0);
    expect(maximum).toBe(1);
  });

  it.each(['row', 'completed-step'] as const)(
    'rolls back source, locator, raw/token rows and step on %s write failure',
    async (phase) => {
      const context = setup();
      const before = snapshot(context.db);
      context.db.exec(
        phase === 'row'
          ? "CREATE TRIGGER fail_write BEFORE INSERT ON raw_components BEGIN SELECT RAISE(ABORT,'row failure'); END"
          : "CREATE TRIGGER fail_write BEFORE UPDATE OF status ON steps WHEN NEW.status='complete' BEGIN SELECT RAISE(ABORT,'completed-step failure'); END",
      );
      await expect(
        publication.captureComposeAndPublishExtractionSource(context.db, context.input, context.options),
      ).rejects.toThrow(`${phase} failure`);
      assertUnpublished(context, before);
    },
  );

  it.each(['session', 'step'] as const)(
    'refuses a changed %s owner before publication and preserves prior rows',
    async (kind) => {
      const context = setup();
      const before = snapshot(
        context.db,
        preservedTables.filter((table) => table !== 'steps' && table !== 'sessions'),
      );
      const original = CapturedSourceWriter.prototype.publish;
      const other = session.getOrCreateSession(context.db, 'new', undefined, { command: 'analyze extract' }).sessionId;
      vi.spyOn(CapturedSourceWriter.prototype, 'publish').mockImplementation(function (
        this: CapturedSourceWriter,
        ...args
      ) {
        if (kind === 'session')
          context.db.prepare('UPDATE steps SET session_id=? WHERE id=?').run(other, context.input.stepId);
        else context.db.prepare("UPDATE steps SET status='failed' WHERE id=?").run(context.input.stepId);
        return original.apply(this, args);
      });
      await expect(
        publication.captureComposeAndPublishExtractionSource(context.db, context.input, context.options),
      ).rejects.toThrow('Extraction step changed');
      expect(
        snapshot(
          context.db,
          preservedTables.filter((table) => table !== 'steps' && table !== 'sessions'),
        ),
      ).toEqual(before);
      expect(context.db.prepare('SELECT count(*) AS count FROM session_source_envelopes').get()!.count).toBe(0);
      expect(readdirSync(context.options.storageDirectory)).toEqual([]);
    },
  );

  it.each(['acquisition', 'binding', 'finalize', 'after-seal', 'publish'] as const)(
    'cleans private artifacts and preserves durable prior state on cancellation at %s',
    async (phase) => {
      const context = setup();
      const controller = new AbortController();
      const before = snapshot(context.db);
      if (phase === 'acquisition') {
        const original = CapturedSourceWriter.prototype.stageText;
        vi.spyOn(CapturedSourceWriter.prototype, 'stageText').mockImplementation(function (
          this: CapturedSourceWriter,
          ...args
        ) {
          const result = original.apply(this, args);
          controller.abort();
          return result;
        });
      }
      if (phase === 'binding') {
        const original = recordedBindings.createRecordedExtractionBindings;
        vi.spyOn(recordedBindings, 'createRecordedExtractionBindings').mockImplementation((...args) => {
          const bindings = original(...args);
          return {
            ...bindings,
            bindLocation(location) {
              controller.abort();
              return bindings.bindLocation(location);
            },
          };
        });
      }
      if (phase === 'finalize' || phase === 'after-seal') {
        const original = CapturedSourceWriter.prototype.finalize;
        vi.spyOn(CapturedSourceWriter.prototype, 'finalize').mockImplementation(function (
          this: CapturedSourceWriter,
          ...args
        ) {
          if (phase === 'finalize') controller.abort();
          const result = original.apply(this, args);
          if (phase === 'after-seal') controller.abort();
          return result;
        });
      }
      if (phase === 'publish') {
        const original = CapturedSourceWriter.prototype.publish;
        vi.spyOn(CapturedSourceWriter.prototype, 'publish').mockImplementation(function (
          this: CapturedSourceWriter,
          ...args
        ) {
          controller.abort();
          return original.apply(this, args);
        });
      }
      await expect(
        publication.captureComposeAndPublishExtractionSource(context.db, context.input, {
          ...context.options,
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      assertUnpublished(context, before);
    },
  );

  it.each(['foreign-session', 'wrong-step', 'aborted'] as const)(
    'refuses %s before acquiring source or creating private artifacts',
    async (kind) => {
      const context = setup();
      const before = snapshot(context.db);
      const capture = vi.spyOn(records, 'captureSourceEvidenceRecords');
      const controller = new AbortController();
      if (kind === 'aborted') controller.abort();
      const input = {
        ...context.input,
        ...(kind === 'foreign-session' ? { sessionId: 'foreign-example' } : {}),
        ...(kind === 'wrong-step' ? { stepId: -1 } : {}),
      };
      await expect(
        publication.captureComposeAndPublishExtractionSource(context.db, input, {
          ...context.options,
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      expect(snapshot(context.db)).toEqual(before);
      expect(capture).not.toHaveBeenCalled();
      expect(readdirSync(context.directory)).not.toContain('artifacts');
    },
  );

  it('retries transient database writes using the same sealed source, capture and final identity', async () => {
    const context = setup();
    const capture = vi.spyOn(records, 'captureSourceEvidenceRecords');
    const finalize = vi.spyOn(CapturedSourceWriter.prototype, 'finalize');
    const original = CapturedSourceWriter.prototype.publish;
    const descriptors: unknown[] = [];
    vi.spyOn(CapturedSourceWriter.prototype, 'publish').mockImplementation(function (
      this: CapturedSourceWriter,
      ...args
    ) {
      descriptors.push(args[0]);
      if (descriptors.length === 1) throw new Error('database is locked');
      return original.apply(this, args);
    });
    const result = await publication.captureComposeAndPublishExtractionSource(
      context.db,
      context.input,
      context.options,
    );
    expect(capture).toHaveBeenCalledTimes(1);
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(descriptors).toHaveLength(2);
    expect(descriptors[1]).toBe(descriptors[0]);
    expect(context.db.prepare('SELECT digest FROM session_source_envelopes').get()!.digest).toBe(
      result.sourceEvidenceHandle.digest,
    );
  });

  it('returns the real committed source when post-commit reader cleanup throws, without aborting published artifacts', async () => {
    const context = setup();
    const original = CapturedSourceReader.prototype.close;
    const abort = vi.spyOn(CapturedSourceWriter.prototype, 'abort');
    vi.spyOn(CapturedSourceReader.prototype, 'close').mockImplementation(function (this: CapturedSourceReader) {
      original.call(this);
      throw new Error('reader cleanup failure');
    });
    const result = await publication.captureComposeAndPublishExtractionSource(
      context.db,
      context.input,
      context.options,
    );
    expect(context.db.isTransaction).toBe(false);
    expect(context.db.prepare('SELECT status FROM steps WHERE id=?').get(context.input.stepId)!.status).toBe(
      'complete',
    );
    expect(context.db.prepare('SELECT digest FROM session_source_envelopes').get()!.digest).toBe(
      result.sourceEvidenceHandle.digest,
    );
    expect(abort).not.toHaveBeenCalled();
    expect(readdirSync(context.options.storageDirectory)).toEqual([result.sourceEvidenceHandle.storeId]);
  });
});
