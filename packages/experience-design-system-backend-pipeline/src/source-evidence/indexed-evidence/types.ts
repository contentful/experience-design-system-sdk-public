export type EvidenceValue = null | boolean | number | string | { ref: string };
export type EvidenceRecord =
  | { kind: 'object'; entries: Record<string, EvidenceValue> }
  | { kind: 'array'; entries: EvidenceValue[] }
  | { kind: 'text'; entries: string[] };
export interface EvidenceRecordLocation {
  offset: number;
  bytes: number;
  kind: EvidenceRecord['kind'];
  count: number;
}
export interface EvidenceEncodedPage {
  recordId: string;
  kind: EvidenceRecord['kind'];
  total: number;
  offset: number;
  nextOffset: number | null;
  complete: boolean;
  entries: Array<{ key: string; value: EvidenceValue }>;
}
