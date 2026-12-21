import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { DEFAULT_EVIDENCE_MEMORY_POLICY } from '../../../../memory/evidence-memory-policy.js';
import { ImportMemoryCapacityError } from '../../../../memory/evidence-memory-errors.js';
import { measureRawEvidenceRecords } from './raw-evidence-records.js';
import { SOURCE_UNIT_BYTES } from './source-evidence-store/types.js';
import {
  isGenerationMemoryObservation,
  observeGenerationMemoryBound,
} from '../../../../memory/generation-memory-mode.js';

export interface RawComponentReadOptions {
  maxOwnerBytes?: number;
  sourceEvidenceMode?: 'records';
  maxEvidenceOwners?: number;
  maxEvidenceRecordBytes?: number;
  maxSourceBytes?: number;
  maxWorkingSetBytes?: number;
  maxRows?: number;
  maxSelectionBytes?: number;
  signal?: AbortSignal;
}

export const RAW_COMPONENT_OWNER_BYTES = 100 * 1024 * 1024;

const DECODE_EXPANSION = 8;
const ROW_OVERHEAD_BYTES = 256;
const EVIDENCE_CONTAINER_BYTES = 4096;
const RAW_COLUMNS = [
  ['raw_components', 'component_id name source framework review_reasons', 1],
  ['raw_props', 'component_id name type category default_value description token_reference rationale', 5],
  ['raw_prop_allowed_values', 'component_id prop_name value', 1],
  ['raw_slots', 'component_id name description', 2],
  [
    "(SELECT session_id, parent_id AS component_id, slot_name, child_id FROM component_links WHERE kind = 'slot')",
    'component_id slot_name child_id',
    0,
  ],
  ['raw_component_source_evidence', 'component_id candidates_json alternate_sources_json component_facts_json', 1],
] as const;

function positiveLimit(value: number | undefined, fallback: number, name: string): number {
  const limit = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError(`${name} must be a positive safe integer`);
  return limit;
}

function scalarSize(columns: string, alias = 'r'): string {
  return columns
    .split(' ')
    .map((column) => `COALESCE(length(CAST(${alias}.${column} AS BLOB)), 0)`)
    .join(' + ');
}

export class RawComponentReadAdmission {
  readonly where: string;
  readonly parameters: SQLInputValue[];
  readonly hasRows: boolean;
  readonly maxEvidenceRecordBytes: number;
  private readonly ownsTransaction: boolean;
  private readonly maxWorkingSetBytes: number;
  private readonly maxSourceBytes: number;
  private estimatedBytes: number;
  private closed = false;

  constructor(
    private readonly db: DatabaseSync,
    sessionId: string,
    allowedNames: ReadonlySet<string> | undefined,
    componentIds: ReadonlySet<string> | undefined,
    private readonly options: RawComponentReadOptions = {},
  ) {
    this.check();
    if (options.sourceEvidenceMode !== undefined && options.sourceEvidenceMode !== 'records')
      throw new RangeError('Unsupported raw source evidence read mode');
    const maxEvidenceRecordBytes = positiveLimit(
      options.maxEvidenceRecordBytes,
      SOURCE_UNIT_BYTES,
      'maxEvidenceRecordBytes',
    );
    this.maxEvidenceRecordBytes = isGenerationMemoryObservation() ? Number.MAX_SAFE_INTEGER : maxEvidenceRecordBytes;
    const maxOwnerBytes = positiveLimit(options.maxOwnerBytes, RAW_COMPONENT_OWNER_BYTES, 'maxOwnerBytes');
    const maxEvidenceOwners = positiveLimit(options.maxEvidenceOwners, 1, 'maxEvidenceOwners');
    this.maxSourceBytes = positiveLimit(options.maxSourceBytes, SOURCE_UNIT_BYTES, 'maxSourceBytes');
    this.maxWorkingSetBytes = positiveLimit(
      options.maxWorkingSetBytes,
      DEFAULT_EVIDENCE_MEMORY_POLICY.reservationBytes,
      'maxWorkingSetBytes',
    );
    const maxRows = positiveLimit(
      options.maxRows,
      Math.max(1, Math.floor(this.maxWorkingSetBytes / ROW_OVERHEAD_BYTES)),
      'maxRows',
    );
    const maxSelectionBytes = positiveLimit(options.maxSelectionBytes, SOURCE_UNIT_BYTES, 'maxSelectionBytes');
    let selectionBytes = 4;
    let selectionEntries = 1;
    const admitString = (value: string) => {
      this.check();
      if (typeof value !== 'string') throw new TypeError('Raw component selections must contain strings');
      if (value.length > Math.floor((maxSelectionBytes - selectionBytes - 3) / 6))
        this.capacity(
          maxSelectionBytes,
          'Raw component selection exceeds its metadata budget.',
          selectionBytes + 6 * value.length + 3,
          'raw-component-selection',
        );
      selectionBytes += 6 * value.length + 3;
      selectionEntries++;
      this.assertEstimate(selectionBytes, selectionEntries);
    };
    admitString(sessionId);
    for (const selection of [allowedNames, componentIds])
      if (selection) for (const value of selection) admitString(value);
    this.estimatedBytes = this.estimate(selectionBytes, selectionEntries);
    const selectionSql = `SELECT session_id, component_id FROM raw_components WHERE session_id = ?${
      allowedNames ? ' AND name IN (SELECT value FROM json_each(?))' : ''
    }${componentIds ? ' AND component_id IN (SELECT value FROM json_each(?))' : ''}`;
    const selectionParameters: SQLInputValue[] = [sessionId];
    if (allowedNames) selectionParameters.push(JSON.stringify([...allowedNames]));
    if (componentIds) selectionParameters.push(JSON.stringify([...componentIds]));
    this.where = `session_id = ? AND component_id IN (SELECT component_id FROM (${selectionSql}))`;
    this.parameters = [sessionId, ...selectionParameters];
    this.ownsTransaction = !db.isTransaction;
    if (this.ownsTransaction) db.exec('BEGIN');
    try {
      this.check();
      const measureRows = () =>
        RAW_COLUMNS.map(
          ([table, columns, numericColumns]) =>
            `SELECT r.component_id, ${scalarSize(columns)} + ${numericColumns * 8} AS bytes
           FROM ${table} r JOIN selected USING(session_id, component_id)`,
        ).join(' UNION ALL ');
      const measurements = measureRows();
      const measured = db
        .prepare(
          `WITH selected AS NOT MATERIALIZED (${selectionSql}), sized AS (${measurements})
           SELECT COALESCE(SUM(bytes),0) AS bytes, COUNT(*) AS rows FROM sized`,
        )
        .get(...selectionParameters)!;
      const bytes = this.measuredCount(measured.bytes);
      const rows = this.measuredCount(measured.rows);
      if (rows > maxRows)
        this.capacity(
          this.maxWorkingSetBytes,
          'Selected raw component rows exceed the row budget.',
          this.estimate(0, rows),
          'raw-component-rows',
        );
      this.assertEstimate(bytes, rows, this.estimatedBytes);
      this.check();
      const owners = db
        .prepare(
          `WITH selected AS NOT MATERIALIZED (${selectionSql}), sized AS (${measurements})
           SELECT COUNT(*) AS owners, COALESCE(MAX(bytes),0) AS owner_bytes FROM
             (SELECT SUM(bytes) AS bytes FROM sized GROUP BY component_id)`,
        )
        .get(...selectionParameters)!;
      if (this.measuredCount(owners.owner_bytes) > maxOwnerBytes)
        this.capacity(
          maxOwnerBytes,
          'Selected raw component rows exceed the per-owner byte budget.',
          this.measuredCount(owners.owner_bytes),
          'raw-component-owner',
        );
      if (options.sourceEvidenceMode === 'records') {
        if (this.measuredCount(owners.owners) > maxEvidenceOwners)
          this.rejectCapacity(
            maxOwnerBytes,
            maxEvidenceOwners === 1
              ? 'Record-sized raw evidence reads require one selected owner.'
              : 'Record-sized raw evidence reads exceed the admitted owner count.',
          );
        this.check();
        const units = measureRawEvidenceRecords(db, this.where, this.parameters);
        const unitRows = this.measuredCount(units.rows);
        if (this.measuredCount(units.largest) > maxEvidenceRecordBytes)
          this.capacity(
            maxEvidenceRecordBytes,
            'Raw evidence exceeds the per-record byte budget.',
            this.measuredCount(units.largest),
            'raw-evidence-record',
          );
        if (rows + unitRows > maxRows)
          this.capacity(this.maxWorkingSetBytes, 'Raw evidence records exceed the row budget.');
        const containerBytes = this.measuredCount(units.containers) * EVIDENCE_CONTAINER_BYTES;
        this.assertEstimate(0, unitRows, this.estimatedBytes + this.estimate(bytes, rows) + containerBytes);
        this.estimatedBytes += this.estimate(0, unitRows) + containerBytes;
      }
      this.estimatedBytes += this.estimate(bytes, rows);
      this.hasRows = rows > 0;
      if (this.hasRows) this.admitSource(sessionId);
      this.check();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  check(): void {
    this.options.signal?.throwIfAborted();
  }

  rows<T>(query: string): T[] {
    this.check();
    const iterator = this.db.prepare(query).iterate(...this.parameters);
    const rows: T[] = [];
    try {
      for (;;) {
        this.check();
        const next = iterator.next();
        if (next.done) return rows;
        rows.push(next.value as T);
      }
    } finally {
      iterator.return?.();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsTransaction) this.db.exec('ROLLBACK');
  }

  private rejectCapacity(limit: number, message: string): never {
    throw new ImportMemoryCapacityError('reservation-too-large', limit, process.memoryUsage().rss, message);
  }

  private capacity(
    limit: number,
    message: string,
    observedBytes = process.memoryUsage().rss,
    operation = 'raw-component-working-set',
  ): void {
    if (
      observeGenerationMemoryBound({
        bound: 'reservation',
        scope: 'admission',
        operation,
        observedBytes,
        limitBytes: limit,
      })
    )
      return;
    this.rejectCapacity(limit, message);
  }

  private measuredCount(value: SQLOutputValue | undefined): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      this.rejectCapacity(this.maxWorkingSetBytes, 'Raw component read measurements exceed safe integer accounting.');
    return value;
  }

  private estimate(bytes: number, rows: number): number {
    return (
      bytes * (this.options.sourceEvidenceMode === 'records' ? DECODE_EXPANSION * 2 : DECODE_EXPANSION) +
      rows * ROW_OVERHEAD_BYTES
    );
  }

  private assertEstimate(bytes: number, rows: number, retained = 0): void {
    const estimate = this.estimate(bytes, rows) + retained;
    if (!Number.isSafeInteger(estimate))
      this.rejectCapacity(this.maxWorkingSetBytes, 'Raw component read measurements exceed safe integer accounting.');
    if (estimate > this.maxWorkingSetBytes)
      this.capacity(this.maxWorkingSetBytes, 'Raw component read exceeds the estimated working-set budget.', estimate);
  }

  private admitSource(sessionId: string): void {
    this.check();
    const outputs = this.db
      .prepare(
        `SELECT COALESCE(SUM(bytes),0) AS bytes, COUNT(*) AS rows, COALESCE(MAX(bytes),0) AS largest
         FROM (SELECT COALESCE(length(CAST(outputs AS BLOB)),0) AS bytes FROM steps
               WHERE id=(SELECT id FROM steps WHERE session_id=? AND command='analyze extract'
                 ORDER BY id DESC LIMIT 1) AND status='complete')`,
      )
      .get(sessionId)!;
    this.admitSourceMeasurement(outputs);
    const source = this.db
      .prepare(
        `WITH latest AS (SELECT id,status,outputs FROM steps WHERE session_id=? AND command='analyze extract'
                         ORDER BY id DESC LIMIT 1),
         units AS (
           SELECT ${scalarSize('envelope_id session_id digest payload_json', 'e')} + 8 AS bytes
           FROM session_source_envelopes e JOIN latest l
           ON e.envelope_id = CASE WHEN json_valid(l.outputs) THEN json_extract(l.outputs,'$.sourceEnvelopeId') END
           WHERE l.status='complete'
         ) SELECT COALESCE(SUM(bytes),0) AS bytes, COUNT(*) AS rows, COALESCE(MAX(bytes),0) AS largest FROM units`,
      )
      .get(sessionId)!;
    this.admitSourceMeasurement(source);
    if (
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_captured_source_roots'").get()
    ) {
      const descriptor = this.db
        .prepare(
          `SELECT COALESCE(SUM(length(CAST(r.descriptor_json AS BLOB))),0) AS bytes,
                  COUNT(*) AS rows, COALESCE(MAX(length(CAST(r.descriptor_json AS BLOB))),0) AS largest
           FROM session_captured_source_roots r JOIN session_source_envelopes e USING(envelope_id)
           WHERE e.session_id=? AND e.step_id=(SELECT id FROM steps WHERE session_id=?
             AND command='analyze extract' ORDER BY id DESC LIMIT 1)`,
        )
        .get(sessionId, sessionId)!;
      this.admitSourceMeasurement(descriptor);
    }
  }

  private admitSourceMeasurement(measurement: Record<string, SQLOutputValue>): void {
    const bytes = this.measuredCount(measurement.bytes);
    const rows = this.measuredCount(measurement.rows);
    if (this.measuredCount(measurement.largest) > this.maxSourceBytes)
      this.capacity(
        this.maxSourceBytes,
        'Completed source metadata exceeds the source-unit byte budget.',
        this.measuredCount(measurement.largest),
        'raw-source-metadata',
      );
    this.assertEstimate(bytes, rows, this.estimatedBytes);
    this.estimatedBytes += this.estimate(bytes, rows);
    this.check();
  }
}
