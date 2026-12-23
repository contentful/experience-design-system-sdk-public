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
export interface EvidenceRecordDescriptor extends EvidenceRecordLocation {
  recordId: string;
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
export interface EvidenceCatalogAuthority {
  bytes: number;
  sha256: string;
}
export interface EvidenceCatalogPage {
  operation: 'catalog';
  pointer: string;
  total: number;
  offset: number;
  nextOffset: number | null;
  unread: number;
  complete: boolean;
  entries: Array<Record<string, unknown>>;
}
export type EvidenceManifest =
  | { version: 1; root: EvidenceValue; records: Record<string, EvidenceRecordLocation> }
  | {
      version: 2;
      root: EvidenceValue;
      recordCount: number;
      catalog?: EvidenceCatalogAuthority;
      capturedSource?: import('./captured-source-view.js').CapturedEvidenceReference;
    }
  | { version: 3; root: EvidenceValue; recordCount: number };
export interface IndexedEvidenceRequest {
  directory: string;
  signal?: AbortSignal;
  input: Record<string, unknown>;
  rawComponentsInline?: string;
  rawComponents?: readonly import('../../steps/extraction/src/types/component.js').RawComponentDefinition[];
  candidateFree?: boolean;
  savedSourceKey?: string | readonly string[];
  savedSource?: import('../captured-view-binding.js').CapturedExplorationViewBinding;
}
export interface IndexedEvidenceResult {
  digest: string;
  recordCount: number;
  bytes: number;
  index: Record<string, unknown>;
}

export type EvidenceReadOperation =
  | { op: 'component'; pointer: string }
  | { op: 'read'; pointer: string; depth?: number }
  | { op: 'exact'; pointer: string }
  | { op: 'catalog'; pointer: string; offset?: number; limit?: number }
  | { op: 'list'; pointer: string; offset?: number; limit?: number }
  | { op: 'inputs'; pointer: string; offset?: number; limit?: number }
  | { op: 'source'; pointer: string; start: number; end: number; offset?: number }
  | { op: 'candidates'; pointer: string; name: string }
  | { op: 'component_usages'; pointer: string; includeStories?: boolean; offset?: number; limit?: number }
  | { op: 'component_stories'; pointer: string; includeStories?: boolean; offset?: number; limit?: number }
  | { op: 'read_location'; ordinal: number }
  | {
      op: 'prop_evidence';
      pointer: string;
      name: string;
      includeStories?: boolean;
      offset?: number;
      limit?: number;
    }
  | { op: 'find_symbol'; name: string; offset?: number; limit?: number };

export type TreeDirection = 'down' | 'up' | 'both';
export type SessionReadOperation =
  | {
      op: 'component_usages';
      componentId: string;
      references?: 'renders' | 'all';
      includeStories?: boolean;
      offset?: number;
      limit?: number;
    }
  | { op: 'omissions'; componentId: string; offset?: number; limit?: number }
  | { op: 'source'; componentId: string; start?: number; end?: number; column?: number }
  | { op: 'candidates'; componentId: string; name: string }
  | { op: 'model'; componentId: string; name: string }
  | { op: 'component_stories'; componentId: string; includeStories?: boolean; offset?: number; limit?: number }
  | {
      op: 'prop_evidence';
      componentId: string;
      name: string;
      includeStories?: boolean;
      offset?: number;
      limit?: number;
    }
  | { op: 'imports'; componentId: string; offset?: number; limit?: number }
  | { op: 'importers'; componentId: string; offset?: number; limit?: number }
  | Extract<EvidenceReadOperation, { op: 'read_location' | 'find_symbol' }>
  | { op: 'component'; componentId: string }
  | { op: 'validate'; componentId: string; draft: string }
  | { op: 'signals'; componentId: string; category?: string; offset?: number; limit?: number }
  | { op: 'tree'; componentId: string; direction?: TreeDirection; depth?: number }
  | { op: 'findings'; componentId: string }
  | { op: 'files'; componentId: string; offset?: number; limit?: number }
  | { op: 'file'; path: string; offset?: number; limit?: number }
  | { op: 'remote_names'; offset?: number; limit?: number }
  | { op: 'remote_similar'; name: string; limit?: number }
  | { op: 'remote'; remote: string }
  | { op: 'remote_diff'; componentId: string; remoteId: string }
  | { op: 'tokens'; offset?: number; limit?: number }
  | Extract<EvidenceReadOperation, { op: 'read' | 'exact' | 'list' }>;

export type ReadOperationName = EvidenceReadOperation['op'] | SessionReadOperation['op'];
export type EvidenceReadRequest = EvidenceReadOperation & { id: string };
export interface EvidenceReadBatch {
  operations: EvidenceReadRequest[];
}
export type EvidenceReadResponse =
  | { id: string; op: ReadOperationName; ok: true; result: unknown }
  | {
      id: string;
      op: ReadOperationName;
      ok: false;
      error: { code: 'EVIDENCE_READ_FAILED'; message: string };
    };
export interface EvidenceReadBatchResult {
  results: EvidenceReadResponse[];
}
