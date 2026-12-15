import type { ExplorationSourceInput } from '@contentful/experience-design-system-types';
import type { SourceEvidenceHandle } from '../persistence/src/session/repositories/db.js';

export interface CapturedExplorationViewBinding {
  dbPath: string;
  sessionId: string;
  handle: SourceEvidenceHandle;
}
const bindings = new WeakMap<object, CapturedExplorationViewBinding>();
export const capturedExplorationViewBinding = (source: unknown): CapturedExplorationViewBinding | undefined =>
  source && typeof source === 'object' ? bindings.get(source) : undefined;

export function registerCapturedExplorationView(source: object, binding: CapturedExplorationViewBinding): () => void {
  bindings.set(source, Object.freeze({ ...binding, handle: Object.freeze({ ...binding.handle }) }));
  return () => bindings.delete(source);
}

export function capturedProjectionReference(source: ExplorationSourceInput | undefined) {
  const binding = capturedExplorationViewBinding(source);
  if (!source || !binding) return undefined;
  return {
    format: 'captured-projection-reference-v1' as const,
    savedSource: binding,
    captureId: source.captureId,
    captureDigest: source.captureDigest,
    envelopeId: source.envelopeId,
    envelopeDigest: source.envelopeDigest,
    coverage: source.coverage,
    promptCoverage: source.promptCoverage,
    extractionByteBinding: source.extractionByteBinding,
    diagnostics: source.diagnostics,
  };
}
