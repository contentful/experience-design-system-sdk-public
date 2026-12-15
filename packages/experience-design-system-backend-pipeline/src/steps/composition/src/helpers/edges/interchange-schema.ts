export type EdgeProvenance = 'typed-slot' | 'structural' | 'manifest' | 'doc' | `adapter:${string}` | 'agent';

export type CompositionEdge = {
  parent: string;
  child: string;
  slot?: string;
  confidence?: number;
  provenance: EdgeProvenance;
  source?: { path: string; reference?: string; startLine?: number; endLine?: number; text?: string };
};

export type CompositionClaim = {
  edge: CompositionEdge;
  target:
    | { state: 'matched-slot' | 'missing-slot'; slot: string }
    | { state: 'unscoped' | 'unknown-parent' | 'unknown-child' };
};
