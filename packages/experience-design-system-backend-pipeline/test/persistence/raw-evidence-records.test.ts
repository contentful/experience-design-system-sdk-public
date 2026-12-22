import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createStep,
  getOrCreateSession,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { captureSourceEvidence } from '../../src/steps/extraction/source-evidence/capture.js';
import { publishCapturedExtraction } from '../helpers/captured-extraction.js';
import { ImportMemoryCapacityError } from '../../src/memory/evidence-memory-errors.js';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';

const resources: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of resources.splice(0).reverse()) close();
});
const records = { sourceEvidenceMode: 'records' as const, maxWorkingSetBytes: 1024 ** 3 };
function viewComponent(rich: boolean): RawComponentDefinition {
  const text = rich ? 'x'.repeat(2_200_000) : 'string';
  return {
    name: 'View',
    source: 'View.tsx',
    framework: 'react',
    props: [],
    slots: [],
    factSchemaVersion: 4,
    sourceCandidates: Array.from({ length: 4 }, (_, i) => ({
      name: `value${i}`,
      keyPath: [`value${i}`],
      evidenceKinds: [],
      type: text,
      declaredRequired: null,
      sourceDefault: null,
      facts: null,
      observations: [],
      projection: { kind: 'unknown' as const, reason: null },
    })),
    componentFacts: {
      schemaVersion: 2,
      renderables: Array.from({ length: 2 }, (_, i) => ({
        name: `node${i}`,
        delivery: 'node-prop' as const,
        certainty: 'unknown' as const,
        location: null,
        sourceTypeText: text,
      })),
      members: Array.from({ length: 2 }, (_, i) => ({
        name: `member${i}`,
        certainty: 'unknown' as const,
        location: null,
        sourceTypeText: text,
      })),
    },
  };
}
function fixture(rich: boolean) {
  const db = openPipelineDb(':memory:');
  resources.push(() => db.close());
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  storeRawComponents(db, sessionId, [viewComponent(rich)]);
  return { db, sessionId };
}
async function capturedFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'raw-evidence-records-'));
  const path = join(directory, 'View.tsx');
  writeFileSync(path, 'export const View = () => null;');
  const db = openPipelineDb(join(directory, 'pipeline.sqlite'));
  resources.push(() => rmSync(directory, { recursive: true, force: true }));
  resources.push(() => db.close());
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  publishCapturedExtraction(db, {
    sessionId,
    stepId: createStep(db, sessionId, 'analyze extract', {}),
    components: [],
    capture: await captureSourceEvidence({ projectRoot: directory, filePaths: [path] }),
  });
  storeRawComponents(db, sessionId, [viewComponent(false)]);
  return { db, sessionId };
}
describe('record-sized raw evidence', () => {
  it('canonically loads rich evidence above the historical owner cap while individual records fit', () => {
    const { db, sessionId } = fixture(true);
    expect(() => loadRawComponents(db, sessionId, undefined, undefined, { maxOwnerBytes: 8 * 1024 ** 2 })).toThrow(
      ImportMemoryCapacityError,
    );
    const expected = loadRawComponents(db, sessionId, undefined, undefined, { maxOwnerBytes: 32 * 1024 ** 2 });
    const actual = loadRawComponents(db, sessionId, undefined, undefined, records);
    expect(actual).toEqual(expected);
    expect(actual[0]?.componentEvidenceReadStatus).toBe('available');
    expect(actual[0]?.sourceEvidenceReadStatus).toBe('available');
    expect(db.isTransaction).toBe(false);
  });
  it('keeps split observation sections with their owner when explicitly loading a bounded selection', async () => {
    const { db, sessionId } = await capturedFixture();
    const original = loadRawComponents(db, sessionId)[0]!;
    storeRawComponents(db, sessionId, [original, { ...original, name: 'Other', source: 'Other.tsx' }]);
    const limits = {
      maxNodes: 0,
      maxDepth: 0,
      maxReferences: 0,
      maxDeclarations: 0,
      maxSignatures: 0,
      maxObservations: 1,
      maxManifestReads: 0,
    };
    for (const row of db.prepare('SELECT component_id,name FROM raw_components WHERE session_id=?').all(sessionId)) {
      const marker = String(row.name).repeat(700);
      db.prepare(
        'UPDATE raw_component_source_evidence SET component_facts_json=? WHERE session_id=? AND component_id=?',
      ).run(
        JSON.stringify({
          schemaVersion: 2,
          sourceObservations: {
            schemaVersion: 1,
            componentDeclarationId: String(row.name),
            repositoryRoot: marker,
            selectedSourcePaths: [marker],
            observations: [],
            coverage: 'partial',
            limits,
            used: limits,
            omissions: [],
          },
        }),
        sessionId,
        row.component_id,
      );
    }
    const expected = loadRawComponents(db, sessionId);
    expect(() => loadRawComponents(db, sessionId, undefined, undefined, records)).toThrow(/one selected owner/);
    const actual = loadRawComponents(db, sessionId, undefined, undefined, {
      ...records,
      maxEvidenceOwners: 2,
      maxEvidenceRecordBytes: 4096,
    });
    expect(actual).toEqual(expected);
    expect(
      actual.every((owner) => owner.componentFacts?.sourceObservations?.componentDeclarationId === owner.name),
    ).toBe(true);
    expect(() =>
      loadRawComponents(db, sessionId, undefined, undefined, {
        ...records,
        maxEvidenceOwners: 2,
        maxWorkingSetBytes: 1024,
      }),
    ).toThrow(ImportMemoryCapacityError);
    expect(db.isTransaction).toBe(false);
  });

  it.each([
    ['component_facts_json', null],
    ['component_facts_json', '{'],
    ['component_facts_json', '{"schemaVersion":999,"opaque":true}'],
    ['component_facts_json', '{"schemaVersion":2,"members":null}'],
    ['component_facts_json', '{"schemaVersion":2,"__proto__":{"polluted":true}}'],
    ['component_facts_json', '{"schemaVersion":999,"schemaVersion":2}'],
    ['component_facts_json', '{"schemaVersion":2,"sourceObservations":{}}'],
    ['component_facts_json', '{"schemaVersion":2,"sourceObservations":{"fieldSemantics":{"schemaVersion":999}}}'],
    ['component_facts_json', '[]'],
    ['component_facts_json', 'true'],
    ['component_facts_json', '1e999'],
    ['candidates_json', null],
    ['candidates_json', '{'],
    ['candidates_json', '[]'],
    ['candidates_json', '{}'],
    ['candidates_json', '[{}]'],
    ['alternate_sources_json', null],
    ['alternate_sources_json', '[{}]'],
    ['alternate_sources_json', 'false'],
    ['alternate_sources_json', '{'],
  ] as const)('preserves canonical status and DTO parity for %s = %s', (column, value) => {
    const { db, sessionId } = fixture(false);
    db.prepare(`UPDATE raw_component_source_evidence SET ${column}=?`).run(value);
    expect(loadRawComponents(db, sessionId, undefined, undefined, records)).toEqual(loadRawComponents(db, sessionId));
  });

  it('decomposes an oversized source observation object without omitting any section', async () => {
    const { db, sessionId } = await capturedFixture();
    const limits = {
      maxNodes: 0,
      maxDepth: 0,
      maxReferences: 0,
      maxDeclarations: 0,
      maxSignatures: 0,
      maxObservations: 1,
      maxManifestReads: 0,
    };
    const large = 'x'.repeat(3_000_000);
    const sourceObservations = {
      schemaVersion: 1,
      componentDeclarationId: 'declaration',
      selectedSourcePaths: [large],
      repositoryRoot: '\ud800',
      observations: [],
      coverage: 'partial',
      limits,
      used: limits,
      omissions: [
        { reason: large, location: null, count: 1 },
        { reason: large, location: null, count: 1 },
      ],
    };
    db.prepare('UPDATE raw_component_source_evidence SET component_facts_json=?').run(
      JSON.stringify({ schemaVersion: 2, sourceObservations }),
    );
    const expected = loadRawComponents(db, sessionId, undefined, undefined, { maxOwnerBytes: 32 * 1024 ** 2 });
    const actual = loadRawComponents(db, sessionId, undefined, undefined, records);
    expect(actual[0]?.componentFacts?.sourceObservations?.repositoryRoot).toBe('\ud800');
    expect(actual).toEqual(expected);
    expect(actual[0]?.componentEvidenceReadStatus).toBe('available');
    expect(actual[0]?.componentFacts?.sourceObservations?.selectedSourcePaths).toEqual([large]);
  });

  it('never hydrates or parses an aggregate evidence string', () => {
    const { db, sessionId } = fixture(true);
    const parse = vi.spyOn(JSON, 'parse');
    const prepare = db.prepare.bind(db);
    const aggregateReads: string[] = [];
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (/SELECT component_id, fact_schema_version, candidates_json/.test(sql)) aggregateReads.push(sql);
      return prepare(sql);
    });
    loadRawComponents(db, sessionId, undefined, undefined, records);
    expect(aggregateReads).toEqual([]);
    expect(Math.max(...parse.mock.calls.map(([payload]) => Buffer.byteLength(payload)))).toBeLessThan(8 * 1024 ** 2);
  });

  it.each(['candidates_json', 'component_facts_json'] as const)(
    'refuses an oversized individual record in %s before JavaScript decode',
    (column) => {
      const { db, sessionId } = fixture(false);
      const large = 'x'.repeat(8 * 1024 ** 2);
      db.prepare(`UPDATE raw_component_source_evidence SET ${column}=?`).run(
        JSON.stringify(
          column === 'candidates_json' ? [{ type: large }] : { schemaVersion: 2, members: [{ name: large }] },
        ),
      );
      const parse = vi.spyOn(JSON, 'parse');
      expect(() => loadRawComponents(db, sessionId, undefined, undefined, records)).toThrow(ImportMemoryCapacityError);
      expect(parse).not.toHaveBeenCalled();
      expect(db.isTransaction).toBe(false);
    },
  );

  it('refuses aggregate decoded residency before record parsing', () => {
    const { db, sessionId } = fixture(true);
    const parse = vi.spyOn(JSON, 'parse');
    expect(() =>
      loadRawComponents(db, sessionId, undefined, undefined, { ...records, maxWorkingSetBytes: 128 * 1024 ** 2 }),
    ).toThrow(ImportMemoryCapacityError);
    expect(parse).not.toHaveBeenCalled();
    expect(db.isTransaction).toBe(false);
  });

  it('retains an explicitly lowered raw-row owner limit in records mode', () => {
    const { db, sessionId } = fixture(false);
    db.prepare('UPDATE raw_components SET source=?').run('x'.repeat(8 * 1024 ** 2));
    expect(() =>
      loadRawComponents(db, sessionId, undefined, undefined, { ...records, maxOwnerBytes: 8 * 1024 ** 2 }),
    ).toThrow(ImportMemoryCapacityError);
  });

  it('admits only one owner and honors exact ID and empty selections', () => {
    const { db, sessionId } = fixture(false);
    const expected = loadRawComponents(db, sessionId);
    const id = expected[0]!.component_id;
    expect(loadRawComponents(db, sessionId, undefined, new Set([id]), records)).toEqual(expected);
    expect(loadRawComponents(db, sessionId, undefined, new Set(), records)).toEqual([]);
    const second = { ...expected[0]!, name: 'Other', source: 'Other.tsx' };
    storeRawComponents(db, sessionId, [expected[0]!, second]);
    expect(() => loadRawComponents(db, sessionId, undefined, undefined, records)).toThrow(/one selected owner/);
    expect(loadRawComponents(db, sessionId, undefined, new Set([id]), records)).toEqual(expected);
  });

  it('accounts for many tiny logical records before hydration', () => {
    const { db, sessionId } = fixture(false);
    db.prepare('UPDATE raw_component_source_evidence SET candidates_json=?').run(JSON.stringify(Array(2000).fill({})));
    const parse = vi.spyOn(JSON, 'parse');
    expect(() => loadRawComponents(db, sessionId, undefined, undefined, { ...records, maxRows: 1000 })).toThrow(
      ImportMemoryCapacityError,
    );
    expect(parse).not.toHaveBeenCalled();
  });

  it('preserves caller-owned transactions on success, capacity refusal and cancellation', () => {
    const { db, sessionId } = fixture(false);
    db.exec('BEGIN');
    expect(loadRawComponents(db, sessionId, undefined, undefined, records)).toHaveLength(1);
    expect(() =>
      loadRawComponents(db, sessionId, undefined, undefined, { ...records, maxEvidenceRecordBytes: 1 }),
    ).toThrow(ImportMemoryCapacityError);
    expect(() =>
      loadRawComponents(db, sessionId, undefined, undefined, {
        ...records,
        signal: AbortSignal.abort(new Error('canceled read')),
      }),
    ).toThrow('canceled read');
    expect(db.isTransaction).toBe(true);
    db.exec('ROLLBACK');
    expect(db.isTransaction).toBe(false);
  });

  it('releases a partially consumed record iterator and the owned transaction on cancellation', () => {
    const { db, sessionId } = fixture(false);
    const abort = new AbortController();
    const prepare = db.prepare.bind(db);
    let returned = false;
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.includes('ORDER BY component_id, document, ordinal, subordinal')) {
        const iterate = statement.iterate.bind(statement);
        vi.spyOn(statement, 'iterate').mockImplementation((...params) => {
          const inner = iterate(...params);
          return (function* () {
            try {
              for (const row of inner) {
                abort.abort(new Error('canceled records'));
                yield row;
              }
            } finally {
              returned = true;
              inner.return?.();
            }
            return undefined;
          })();
        });
      }
      return statement;
    });
    expect(() => loadRawComponents(db, sessionId, undefined, undefined, { ...records, signal: abort.signal })).toThrow(
      'canceled records',
    );
    expect(returned).toBe(true);
    expect(db.isTransaction).toBe(false);
  });

  it('preserves bounded JavaScript-valid JSON outside SQLite nesting support', () => {
    const { db, sessionId } = fixture(false);
    const candidate = loadRawComponents(db, sessionId)[0]!.sourceCandidates![0]!;
    const nested = '['.repeat(1002) + '0' + ']'.repeat(1002);
    const payload = '[' + JSON.stringify(candidate).slice(0, -1) + ',"opaque":' + nested + '}]';
    db.prepare('UPDATE raw_component_source_evidence SET candidates_json=?').run(payload);
    expect(loadRawComponents(db, sessionId, undefined, undefined, records)).toEqual(loadRawComponents(db, sessionId));
    expect(loadRawComponents(db, sessionId, undefined, undefined, records)[0]?.sourceEvidenceReadStatus).toBe(
      'available',
    );
  });
  it('admits canonical-validation container overhead inside a fact section before decoding', () => {
    const { db, sessionId } = fixture(false);
    db.prepare('UPDATE raw_component_source_evidence SET component_facts_json=?').run(
      JSON.stringify({ schemaVersion: 2, members: Array(20_000).fill({}) }),
    );
    const parse = vi.spyOn(JSON, 'parse');
    expect(() =>
      loadRawComponents(db, sessionId, undefined, undefined, { ...records, maxWorkingSetBytes: 16 * 1024 ** 2 }),
    ).toThrow(ImportMemoryCapacityError);
    expect(parse).not.toHaveBeenCalled();
    expect(db.isTransaction).toBe(false);
  });

  it('retains canonical corrupt status when bounded nested facts exceed validator recursion', () => {
    const { db, sessionId } = fixture(false);
    const payload = '{"schemaVersion":2,"opaque":' + '['.repeat(20_000) + '0' + ']'.repeat(20_000) + '}';
    db.prepare('UPDATE raw_component_source_evidence SET component_facts_json=?').run(payload);
    const expected = loadRawComponents(db, sessionId);
    expect(expected[0]?.componentEvidenceReadStatus).toBe('corrupt');
    expect(loadRawComponents(db, sessionId, undefined, undefined, records)).toEqual(expected);
  });
});
