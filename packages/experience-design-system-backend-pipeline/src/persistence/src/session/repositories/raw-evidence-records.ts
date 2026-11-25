import { profileImportSync } from '../../../../profiling/import-profile.js';
import { startImportWorkTiming } from '../../../../profiling/work-timing.js';
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import type { RawComponentReadAdmission } from './raw-component-read-admission.js';
import { readComponentFacts, readComponentFactsJson, type ComponentFactsRead } from './component-facts-validation.js';

export interface RawEvidenceRow {
  component_id: string;
  fact_schema_version: number | null;
  candidates_json: string | null;
  alternate_sources_json: string | null;
  component_facts_json: string | null;
  records?: { candidates: unknown; alternates: unknown; facts: unknown };
}

const EVIDENCE_DOCUMENTS = [
  ['candidates', 'candidates_json'],
  ['alternates', 'alternate_sources_json'],
  ['facts', 'component_facts_json'],
] as const;

function rawEvidenceDocumentsQuery(where: string): string {
  return `WITH selected AS (SELECT * FROM raw_component_source_evidence WHERE ${where}),
    documents AS (${EVIDENCE_DOCUMENTS.map(
      ([document, column]) => `SELECT component_id, '${document}' AS document, ${column} AS payload FROM selected`,
    ).join(' UNION ALL ')})`;
}

function rawEvidenceRecordQuery(where: string, wholeBelowBytes = 0): string {
  return `${rawEvidenceDocumentsQuery(where)}, roots AS (
      SELECT component_id, document, payload AS encoded_payload, payload IS NULL AS missing,
        CASE WHEN json_valid(payload) THEN payload END AS payload,
        CASE WHEN json_valid(payload) THEN json_type(payload) END AS kind FROM documents
    ), units AS (
      SELECT component_id, document, 'root' AS section, -1 AS ordinal, 0 AS subordinal, NULL AS key,
        CASE WHEN missing THEN 'missing'
          WHEN length(CAST(encoded_payload AS BLOB)) <= ${wholeBelowBytes} THEN 'encoded-json'
          WHEN kind IS NULL THEN 'invalid' ELSE kind END AS type,
        CASE WHEN kind IS NULL OR length(CAST(encoded_payload AS BLOB)) <= ${wholeBelowBytes}
          THEN encoded_payload WHEN kind NOT IN ('object','array') THEN json_extract(payload,'$') END AS value FROM roots
      UNION ALL
      SELECT r.component_id, r.document, 'member', j.id, 0, j.key,
        CASE WHEN r.document='facts' AND j.key='sourceObservations' AND j.type='object'
          THEN 'split-object' ELSE j.type END,
        CASE WHEN r.document='facts' AND j.key='sourceObservations' AND j.type='object'
          THEN NULL ELSE j.value END
      FROM roots r JOIN json_each(r.payload) j
      WHERE length(CAST(r.payload AS BLOB)) > ${wholeBelowBytes}
        AND ((r.document='facts' AND r.kind='object') OR (r.document!='facts' AND r.kind='array'))
      UNION ALL
      SELECT r.component_id, r.document, 'observation', p.id, j.id + 1, j.key, j.type, j.value
      FROM roots r JOIN json_each(r.payload) p JOIN json_each(CASE WHEN p.type='object' THEN p.value END) j
      WHERE length(CAST(r.payload AS BLOB)) > ${wholeBelowBytes}
        AND r.document='facts' AND r.kind='object' AND p.key='sourceObservations' AND p.type='object'
    ) SELECT * FROM units`;
}

export function measureRawEvidenceRecords(
  db: DatabaseSync,
  where: string,
  parameters: SQLInputValue[],
): Record<string, SQLOutputValue> {
  const units = profileImportSync(
    'raw-components.measure.record-units',
    () =>
      db
        .prepare(
          `SELECT COUNT(*) AS rows, COALESCE(MAX(
    CASE WHEN type IN ('object','array') THEN length(CAST(value AS BLOB))
      WHEN type='true' THEN 4 WHEN type='false' THEN 5
      ELSE length(CAST(json_quote(value) AS BLOB)) END
      + COALESCE(length(CAST(json_quote(key) AS BLOB)),0)),0) AS largest
    FROM (${rawEvidenceRecordQuery(where)})`,
        )
        .get(...parameters)!,
  );
  const containers = profileImportSync(
    'raw-components.measure.containers',
    () =>
      db
        .prepare(
          `${rawEvidenceDocumentsQuery(where)}
    SELECT COUNT(*) AS containers FROM documents d
    JOIN json_tree(CASE WHEN json_valid(d.payload) THEN d.payload END) t
    WHERE t.type IN ('object','array')`,
        )
        .get(...parameters)!,
  );
  return { ...units, ...containers };
}

interface EvidenceUnit {
  component_id: string;
  document: 'candidates' | 'alternates' | 'facts';
  section: 'root' | 'member' | 'observation';
  key: string | number | null;
  type: string;
  value: string | number | Uint8Array | null;
}

function decodeSqliteText(value: Uint8Array): string {
  const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i + 2 < bytes.length; i++) {
    if (
      bytes[i] === 0xed &&
      bytes[i + 1]! >= 0xa0 &&
      bytes[i + 1]! <= 0xbf &&
      bytes[i + 2]! >= 0x80 &&
      bytes[i + 2]! <= 0xbf
    ) {
      parts.push(bytes.subarray(start, i).toString('utf8'));
      parts.push(
        String.fromCharCode(((bytes[i]! & 0x0f) << 12) | ((bytes[i + 1]! & 0x3f) << 6) | (bytes[i + 2]! & 0x3f)),
      );
      i += 2;
      start = i + 1;
    }
  }
  parts.push(bytes.subarray(start).toString('utf8'));
  return parts.join('');
}

export function readRawEvidenceFacts(row: RawEvidenceRow): ComponentFactsRead {
  if (!row.records) return readComponentFactsJson(row.component_facts_json);
  try {
    return readComponentFacts(row.records.facts);
  } catch {
    return { status: 'corrupt' };
  }
}

function decode(unit: EvidenceUnit): unknown {
  switch (unit.type) {
    case 'missing':
      return undefined;
    case 'invalid':
      return null;
    case 'encoded-json':
      try {
        return JSON.parse(String(unit.value)) as unknown;
      } catch {
        return null;
      }
    case 'text':
      return decodeSqliteText(unit.value as Uint8Array);
    case 'true':
      return true;
    case 'false':
      return false;
    case 'null':
      return null;
    case 'split-object':
      return {};
    case 'object':
    case 'array':
    case 'integer':
    case 'real':
      return JSON.parse(String(unit.value)) as unknown;
    default:
      return unit.value;
  }
}

function setMember(object: object, key: string | number | null, value: unknown): void {
  Object.defineProperty(object, String(key), { value, writable: true, enumerable: true, configurable: true });
}

export function loadRawEvidenceRecords(db: DatabaseSync, admission: RawComponentReadAdmission): RawEvidenceRow[] {
  const rows = admission.rows<RawEvidenceRow>(`SELECT component_id, fact_schema_version,
    CASE WHEN candidates_json IS NULL THEN NULL ELSE '' END AS candidates_json,
    CASE WHEN alternate_sources_json IS NULL THEN NULL ELSE '' END AS alternate_sources_json,
    CASE WHEN component_facts_json IS NULL THEN NULL ELSE '' END AS component_facts_json
    FROM raw_component_source_evidence WHERE ${admission.where}`);
  const byId = new Map(
    rows.map((row) => {
      row.records = { candidates: undefined, alternates: [], facts: undefined };
      return [row.component_id, row];
    }),
  );
  admission.check();
  const iterator = db
    .prepare(
      `SELECT component_id, document, section, key, type,
    CASE WHEN type IN ('integer','real') THEN json_quote(value)
      WHEN type='text' THEN CAST(value AS BLOB) ELSE value END AS value
    FROM (${rawEvidenceRecordQuery(admission.where, admission.maxEvidenceRecordBytes)}) ORDER BY component_id, document, ordinal, subordinal`,
    )
    .iterate(...admission.parameters);
  const timing = startImportWorkTiming('raw-components.evidence-records');
  const decodeUnit = (unit: EvidenceUnit) => (timing ? timing.measure('decodeMs', () => decode(unit)) : decode(unit));
  let status: 'success' | 'error' | 'cancelled' = 'success';
  let observations: object | undefined;
  try {
    for (;;) {
      admission.check();
      const next = timing ? timing.measure('sqlReadMs', () => iterator.next()) : iterator.next();
      if (!next.done) timing?.count('recordCount');
      if (next.done) break;
      const unit = next.value as unknown as EvidenceUnit;
      const records = byId.get(unit.component_id)!.records!;
      if (unit.section === 'root') {
        records[unit.document] =
          unit.type === 'object' && unit.document === 'facts'
            ? {}
            : unit.type === 'array' && unit.document !== 'facts'
              ? []
              : unit.type === 'array' || unit.type === 'object'
                ? null
                : decodeUnit(unit);
        if (unit.document === 'alternates' && unit.type === 'missing') records.alternates = [];
      } else if (unit.section === 'observation') {
        setMember(observations!, unit.key, decodeUnit(unit));
      } else {
        const value = decodeUnit(unit);
        setMember(records[unit.document] as object, unit.key, value);
        if (unit.type === 'split-object') observations = value as object;
      }
    }
    return rows;
  } catch (error) {
    status = error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'error';
    throw error;
  } finally {
    timing?.end(status);
    iterator.return?.();
  }
}
