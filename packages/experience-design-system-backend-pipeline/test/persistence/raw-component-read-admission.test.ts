import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getOrCreateSession,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
  createStep,
  updateStep,
} from '../../src/persistence/src/session/repositories/db.js';
import { ImportMemoryCapacityError } from '../../src/memory/evidence-memory-errors.js';
import {
  currentGenerationMemoryObservation,
  withGenerationMemoryObservation,
} from '../../src/memory/generation-memory-mode.js';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';

const load = loadRawComponents;

it('observes raw owner and residency budgets during generation while retaining bounded standalone reads', () => {
  const value = fixture();
  const options = { maxOwnerBytes: 16, maxWorkingSetBytes: 128 };
  expect(() => load(value.db, value.sessionId, new Set(['Selected']), undefined, options)).toThrow(
    ImportMemoryCapacityError,
  );
  withGenerationMemoryObservation(() => {
    const log = vi.spyOn(currentGenerationMemoryObservation()!, 'observe').mockImplementation(() => {});
    const selected = load(value.db, value.sessionId, new Set(['Selected']), undefined, options);
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({ name: 'Selected', props: [{ name: 'label', type: 'string' }] });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ scope: 'admission', limitBytes: expect.any(Number) }));
    expect(() => load(value.db, value.sessionId, undefined, undefined, { maxOwnerBytes: 0 })).toThrow(RangeError);
  });
});
const resources: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of resources.splice(0).reverse()) close();
});

function component(name: string): RawComponentDefinition {
  return {
    name,
    source: `src/${name}.tsx`,
    framework: 'react',
    props: [{ name: 'label', type: 'string', required: false, defaultValue: 'label', allowedValues: ['a', 'b'] }],
    slots: [{ name: 'content', isDefault: true, allowedComponents: ['Child'] }],
  };
}
function fixture(path = ':memory:') {
  const db = openPipelineDb(path);
  resources.push(() => db.close());
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  storeRawComponents(db, sessionId, [component('Selected'), component('Unselected')]);
  db.prepare(
    'INSERT INTO raw_component_source_evidence(session_id,component_id) SELECT session_id,component_id FROM raw_components',
  ).run();
  const ids = db.prepare('SELECT name, component_id FROM raw_components').all() as Array<{
    name: string;
    component_id: string;
  }>;
  return { db, sessionId, selectedId: ids.find((row) => row.name === 'Selected')!.component_id };
}

describe('raw component read admission', () => {
  it('rejects selected payload capacity before hydration or JSON parsing', () => {
    const { db, sessionId } = fixture();
    const parse = vi.spyOn(JSON, 'parse');
    expect(() => load(db, sessionId, new Set(['Selected']), undefined, { maxOwnerBytes: 1 })).toThrow(
      ImportMemoryCapacityError,
    );
    expect(parse).not.toHaveBeenCalled();
  });

  it('does not hydrate huge unselected metadata, props, values, slots or evidence', () => {
    const { db, sessionId } = fixture();
    const expected = load(db, sessionId, new Set(['Selected']));
    const huge = 'x'.repeat(9 * 1024 ** 2);
    db.prepare("UPDATE raw_components SET review_reasons=? WHERE name='Unselected'").run(huge);
    db.prepare('UPDATE raw_props SET default_value=? WHERE component_id != ?').run(huge, expected[0]!.component_id);
    db.prepare('UPDATE raw_prop_allowed_values SET value=? WHERE component_id != ?').run(
      huge,
      expected[0]!.component_id,
    );
    db.prepare('UPDATE raw_slots SET description=? WHERE component_id != ?').run(huge, expected[0]!.component_id);
    db.prepare('UPDATE raw_slot_allowed_components SET allowed_component=? WHERE component_id != ?').run(
      huge,
      expected[0]!.component_id,
    );
    db.prepare('UPDATE raw_component_source_evidence SET component_facts_json=? WHERE component_id != ?').run(
      huge,
      expected[0]!.component_id,
    );
    const statements: string[] = [];
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (
        /SELECT .*FROM raw_|FROM raw_(components|props|prop_allowed_values|slots|slot_allowed_components|component_source_evidence)/s.test(
          sql,
        )
      )
        statements.push(sql);
      return prepare(sql);
    });
    expect(load(db, sessionId, new Set(['Selected']))).toEqual(expected);
    const hydration = statements.filter((sql) => !/COUNT|SUM|MAX|length\(/i.test(sql));
    expect(hydration).toHaveLength(6);
    expect(hydration.every((sql) => /json_each\(/.test(sql))).toBe(true);
    expect(() => load(db, sessionId, new Set(['Unselected']), undefined, { maxOwnerBytes: 8 * 1024 ** 2 })).toThrow(
      ImportMemoryCapacityError,
    );
  });

  it('preserves name/ID intersection, empty and undefined selections and property order', () => {
    const { db, sessionId, selectedId } = fixture();
    expect(load(db, sessionId).map((row) => row.name)).toEqual(['Selected', 'Unselected']);
    expect(load(db, sessionId, new Set(['Selected']), new Set([selectedId]))[0]!.props[0]!.allowedValues).toEqual([
      'a',
      'b',
    ]);
    expect(load(db, sessionId, new Set(['Unselected']), new Set([selectedId]))).toEqual([]);
    expect(load(db, sessionId, new Set())).toEqual([]);
    expect(load(db, sessionId, undefined, new Set())).toEqual([]);
  });

  it('counts UTF-8 rather than code units for multibyte values', () => {
    const { db, sessionId, selectedId } = fixture();
    db.prepare('UPDATE raw_props SET default_value=? WHERE component_id=?').run('界'.repeat(400), selectedId);
    expect(() => load(db, sessionId, undefined, new Set([selectedId]), { maxOwnerBytes: 1000 })).toThrow(
      ImportMemoryCapacityError,
    );
  });

  it('preserves duplicate names in different source files and selects IDs independently', () => {
    const { db, sessionId } = fixture();
    const first = { ...component('Same'), source: 'src/first.tsx' };
    const second = { ...component('Same'), source: 'src/second.tsx' };
    storeRawComponents(db, sessionId, [first, second]);
    const matches = load(db, sessionId, new Set(['Same']));
    expect(matches.map((row) => row.source)).toEqual([first.source, second.source]);
    expect(load(db, sessionId, new Set(['Same']), new Set([matches[1]!.component_id]))).toEqual([matches[1]]);
  });

  it('keeps hydrated payload constant as the unselected inventory grows', () => {
    const { db, sessionId } = fixture();
    const prepare = db.prepare.bind(db);
    let hydratedRows = 0;
    let hydratedBytes = 0;
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (/FROM raw_\w+ WHERE/.test(sql) && !/length\(|COUNT\(/i.test(sql)) {
        const iterate = statement.iterate.bind(statement);
        vi.spyOn(statement, 'iterate').mockImplementation((...parameters) => {
          const inner = iterate(...parameters);
          return (function* () {
            try {
              for (const row of inner) {
                hydratedRows++;
                hydratedBytes += Buffer.byteLength(JSON.stringify(row));
                yield row;
              }
            } finally {
              inner.return?.();
            }
            return undefined;
          })();
        });
      }
      return statement;
    });
    const measure = () => {
      hydratedRows = 0;
      hydratedBytes = 0;
      const before = process.memoryUsage();
      const cpu = process.cpuUsage();
      const start = performance.now();
      const output = load(db, sessionId, new Set(['Selected']));
      const after = process.memoryUsage();
      return {
        output,
        observation: {
          hydratedRows,
          hydratedBytes,
          wallMs: performance.now() - start,
          cpuMicros: process.cpuUsage(cpu),
          rssBefore: before.rss,
          rssAfter: after.rss,
          heapBefore: before.heapUsed,
          heapAfter: after.heapUsed,
        },
      };
    };
    const small = measure();
    const insertIdentity = prepare('INSERT INTO components(session_id,component_id) VALUES(?,?)');
    const insertComponent = prepare(
      'INSERT INTO raw_components(session_id,component_id,name,source,framework,extracted_at) VALUES(?,?,?,?,?,?)',
    );
    const insertProp = prepare(
      'INSERT INTO raw_props(session_id,component_id,name,type,required,position,default_value) VALUES(?,?,?,?,?,?,?)',
    );
    const value = 'x'.repeat(32 * 1024);
    db.exec('BEGIN');
    try {
      for (let i = 0; i < 1000; i++) {
        insertIdentity.run(sessionId, `other-${i}`);
        insertComponent.run(sessionId, `other-${i}`, `Other${i}`, `src/${i}.tsx`, 'react', '2000-01-01');
        insertProp.run(sessionId, `other-${i}`, 'label', 'string', 0, 0, value);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const large = measure();
    expect(large.output).toEqual(small.output);
    expect(large.observation.hydratedRows).toBe(small.observation.hydratedRows);
    expect(large.observation.hydratedBytes).toBe(small.observation.hydratedBytes);
    expect(small.observation.hydratedRows).toBe(7);
    console.log(JSON.stringify({ rawReadObservations: { small: small.observation, large: large.observation } }));
  });

  it('admits row overhead even for many empty payloads', () => {
    const { db, sessionId, selectedId } = fixture();
    const insert = db.prepare(
      'INSERT INTO raw_prop_allowed_values(session_id, component_id, prop_name, position, value) VALUES(?,?,?,?,?)',
    );
    for (let i = 2; i < 100; i++) insert.run(sessionId, selectedId, 'label', i, '');
    expect(() => load(db, sessionId, undefined, new Set([selectedId]), { maxRows: 50 })).toThrow(
      ImportMemoryCapacityError,
    );
    expect(() => load(db, sessionId, undefined, new Set([selectedId]), { maxWorkingSetBytes: 20_000 })).toThrow(
      ImportMemoryCapacityError,
    );
  });

  it.each([NaN, Infinity, -1, 0, 1.1, Number.MAX_SAFE_INTEGER + 1])('rejects invalid limits %s', (invalid) => {
    const { db, sessionId } = fixture();
    for (const name of [
      'maxOwnerBytes',
      'maxSourceBytes',
      'maxWorkingSetBytes',
      'maxRows',
      'maxSelectionBytes',
    ] as const)
      expect(() => load(db, sessionId, undefined, undefined, { [name]: invalid })).toThrow(RangeError);
  });

  it('admits selection metadata before serializing a huge scalar', () => {
    const { db, sessionId } = fixture();
    const serialize = vi.spyOn(JSON, 'stringify');
    const oversizedName = 'x'.repeat(2 * 1024 ** 2);
    expect(() => load(db, sessionId, new Set([oversizedName]))).toThrow(ImportMemoryCapacityError);
    expect(
      serialize.mock.calls.some(
        ([value]) => value === oversizedName || (Array.isArray(value) && value.includes(oversizedName)),
      ),
    ).toBe(false);
  });

  it('rejects an explicitly null limit rather than treating it as an omitted option', () => {
    const { db, sessionId } = fixture();
    for (const name of [
      'maxOwnerBytes',
      'maxSourceBytes',
      'maxWorkingSetBytes',
      'maxRows',
      'maxSelectionBytes',
    ] as const)
      expect(() => load(db, sessionId, undefined, undefined, { [name]: null as unknown as number })).toThrow(
        RangeError,
      );
  });

  it('honors pre-read cancellation and preserves its reason', () => {
    const { db, sessionId } = fixture();
    const signal = AbortSignal.abort(new Error('read canceled'));
    expect(() => load(db, sessionId, undefined, undefined, { signal })).toThrow('read canceled');
    expect(db.isTransaction).toBe(false);
  });

  it('stops a partially consumed row iterator and releases its read snapshot on cancellation', () => {
    const { db, sessionId } = fixture();
    const abort = new AbortController();
    const prepare = db.prepare.bind(db);
    let yielded = 0;
    let released = false;
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.includes('FROM raw_prop_allowed_values WHERE')) {
        const iterate = statement.iterate.bind(statement);
        vi.spyOn(statement, 'iterate').mockImplementation((...parameters) => {
          const inner = iterate(...parameters);
          return (function* () {
            try {
              for (const row of inner) {
                yielded++;
                abort.abort(new Error('interrupted rows'));
                yield row;
              }
            } finally {
              released = true;
              inner.return?.();
            }
            return undefined;
          })();
        });
      }
      return statement;
    });
    expect(() => load(db, sessionId, undefined, undefined, { signal: abort.signal })).toThrow('interrupted rows');
    expect(yielded).toBe(1);
    expect(released).toBe(true);
    expect(db.isTransaction).toBe(false);
    db.exec('BEGIN');
    db.exec('ROLLBACK');
  });

  it('accepts the exact row boundary and rejects the next row without changing output', () => {
    const { db, sessionId, selectedId } = fixture();
    const expected = load(db, sessionId, undefined, new Set([selectedId]));
    expect(load(db, sessionId, undefined, new Set([selectedId]), { maxRows: 7 })).toEqual(expected);
    expect(() => load(db, sessionId, undefined, new Set([selectedId]), { maxRows: 6 })).toThrow(
      ImportMemoryCapacityError,
    );
  });

  it('counts aggregate residency separately from each owner and admits its exact boundary', () => {
    const { db, sessionId } = fixture();
    const expected = load(db, sessionId);
    const findMinimumBudget = (names?: Set<string>) => {
      let low = 1;
      let high = 100_000;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        try {
          load(db, sessionId, names, undefined, { maxWorkingSetBytes: mid });
          high = mid;
        } catch (error) {
          if (!(error instanceof ImportMemoryCapacityError)) throw error;
          low = mid + 1;
        }
      }
      return low;
    };
    const whole = findMinimumBudget();
    const single = findMinimumBudget(new Set(['Selected']));
    expect(whole).toBeGreaterThan(single);
    expect(load(db, sessionId, undefined, undefined, { maxWorkingSetBytes: whole })).toEqual(expected);
    expect(() => load(db, sessionId, undefined, undefined, { maxWorkingSetBytes: whole - 1 })).toThrow(
      ImportMemoryCapacityError,
    );
  });

  it('rejects huge completed step output before opening or parsing the source', () => {
    const { db, sessionId } = fixture();
    const step = createStep(db, sessionId, 'analyze extract', {});
    updateStep(db, step, 'complete', { sourceEnvelopeId: 'x'.repeat(1024) });
    const parse = vi.spyOn(JSON, 'parse');
    expect(() => load(db, sessionId, undefined, undefined, { maxSourceBytes: 512 })).toThrow(ImportMemoryCapacityError);
    expect(parse).not.toHaveBeenCalled();
    expect(db.isTransaction).toBe(false);
  });

  it('leaves caller transaction ownership and rollback intact', () => {
    const { db, sessionId } = fixture();
    db.exec('BEGIN');
    db.prepare("UPDATE raw_props SET default_value='changed'").run();
    expect(load(db, sessionId)[0]!.props[0]!.defaultValue).toBe('changed');
    expect(db.isTransaction).toBe(true);
    expect(() => load(db, sessionId, undefined, undefined, { maxRows: 1 })).toThrow(ImportMemoryCapacityError);
    expect(db.isTransaction).toBe(true);
    db.exec('ROLLBACK');
    expect(load(db, sessionId)[0]!.props[0]!.defaultValue).toBe('label');
    expect(db.isTransaction).toBe(false);
    expect(db.prepare('SELECT name FROM sqlite_temp_master').all()).toEqual([]);
  });

  it('reads on a read-only connection without temporary tables or database changes', () => {
    const directory = mkdtempSync(join(tmpdir(), 'raw-read-'));
    resources.push(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, 'pipeline.db');
    const { db, sessionId } = fixture(path);
    const expected = load(db, sessionId, new Set(['Selected']));
    const readonly = new DatabaseSync(path, { readOnly: true });
    resources.push(() => readonly.close());
    expect(load(readonly, sessionId, new Set(['Selected']))).toEqual(expected);
    expect(readonly.isTransaction).toBe(false);
    expect(readonly.prepare('SELECT name FROM sqlite_temp_master').all()).toEqual([]);
  });
});
