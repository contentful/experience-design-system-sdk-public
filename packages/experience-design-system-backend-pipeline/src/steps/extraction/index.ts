export type {
  ExtractionDiagnostics,
  SourceCandidate,
  SourceCandidateSource,
  SourceFactLocation,
} from './src/candidates/types.js';

export { captureSourceEvidence } from './source-evidence/capture.js';
export type { CaptureSourceEvidenceRequest, SourceCapture } from './source-evidence/types.js';

export type { NativeSourceShape, SourceTypeGraph } from './src/candidates/types.js';

export type { SourceEvidenceInventory } from './source-evidence/discovery.js';
export type { SourceReferenceIndex } from './src/types/source-references.js';
