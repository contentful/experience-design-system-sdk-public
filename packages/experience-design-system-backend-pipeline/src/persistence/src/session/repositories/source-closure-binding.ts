import {
  bindSourceClosureToCapture,
  type CapturedSourceHashBinding,
} from '../../../../steps/extraction/src/candidates/bind-source-candidates.js';
import type { CompletedSourceEvidence } from './db.js';
import type {
  SourceClosureCaptureBinding,
  SourceClosureEvidence,
} from '../../../../steps/extraction/source-closure/source-evidence.js';
import type { CapturedSourceReader } from './source-evidence-store/reader.js';
import { SOURCE_UNIT_BYTES } from './source-evidence-store/types.js';
import { createGenerationHashBindings } from '../../../../source-evidence/generation-captured-source/hash-lookup.js';

export interface CapturedClosureSource {
  readonly readiness: 'ready';
  readonly captureBinding: Readonly<SourceClosureCaptureBinding>;
  readonly hashes: CapturedSourceHashBinding;
  close(): void;
}

const issuedClosureSources = new WeakMap<CapturedClosureSource, () => void>();

export function createCapturedClosureSource(
  authority: CapturedSourceReader,
  options: { storageDirectory?: string; signal?: AbortSignal } = {},
): CapturedClosureSource {
  const signal = options.signal;
  signal?.throwIfAborted();
  authority.assertCurrent();
  let captureId: unknown, captureDigest: unknown;
  let offset: number | null = 0;
  while (offset !== null) {
    signal?.throwIfAborted();
    const page = authority.section(authority.capture, offset, 20);
    for (const entry of page.entries) {
      if (entry.key === 'captureId' || entry.key === 'digest') {
        const value =
          typeof entry.value === 'string' ? entry.value : authority.readBoundedRecord(entry.value, SOURCE_UNIT_BYTES);
        if (entry.key === 'captureId') captureId = value;
        else captureDigest = value;
      }
    }
    if (page.nextOffset !== null && page.nextOffset <= offset)
      throw new Error('Captured identity cursor did not advance');
    offset = page.nextOffset;
  }
  if (typeof captureId !== 'string' || typeof captureDigest !== 'string')
    throw new Error('Invalid committed capture identity');
  const captureBinding = Object.freeze({
    captureId,
    captureDigest,
    envelopeId: authority.handle.envelopeId,
    envelopeDigest: authority.handle.digest,
    sessionId: authority.handle.sessionId,
    extractionStepId: authority.handle.extractionStepId,
  });
  const indexes = createGenerationHashBindings(authority, { storageDirectory: options.storageDirectory, signal });
  let closed = false;
  const source: CapturedClosureSource = Object.freeze({
    readiness: 'ready',
    captureBinding,
    hashes: Object.freeze({ ...indexes.closure, captured: Object.freeze(indexes.closure.captured) }),
    close() {
      if (closed) return;
      closed = true;
      indexes.close();
    },
  });
  issuedClosureSources.set(source, () => {
    if (closed) throw new Error('Captured closure source is closed');
    signal?.throwIfAborted();
    authority.assertCurrent();
  });
  return source;
}

function unavailableClosure(evidence: SourceClosureEvidence, reason: string): SourceClosureEvidence {
  return {
    ...evidence,
    status: 'unavailable',
    binding: 'unavailable',
    reason,
    nodes: evidence.nodes.map((node) => ({ ...node, location: { ...node.location, binding: 'unavailable' } })),
  };
}
export function validateSavedSourceClosure(
  evidence: SourceClosureEvidence,
  source: CompletedSourceEvidence | CapturedClosureSource,
): SourceClosureEvidence {
  if (source.readiness !== 'ready') return unavailableClosure(evidence, source.reason);
  if ('captureBinding' in source) {
    const assertCurrent = issuedClosureSources.get(source);
    if (!assertCurrent) throw new Error('Unissued captured closure source');
    assertCurrent();
  }
  const current =
    'captureBinding' in source
      ? source.captureBinding
      : {
          captureId: source.envelope.capture.captureId,
          captureDigest: source.envelope.capture.digest,
          envelopeId: source.envelope.envelopeId,
          envelopeDigest: source.envelope.digest,
          sessionId: source.envelope.sessionId,
          extractionStepId: source.envelope.extractionStepId,
        };
  const binding = evidence.captureBinding;
  if (
    !binding ||
    binding.captureId !== current.captureId ||
    binding.captureDigest !== current.captureDigest ||
    binding.envelopeId !== current.envelopeId ||
    binding.envelopeDigest !== current.envelopeDigest ||
    binding.sessionId !== current.sessionId ||
    binding.extractionStepId !== current.extractionStepId
  )
    return unavailableClosure(evidence, 'capture-envelope-mismatch');
  const bound =
    'captureBinding' in source
      ? bindSourceClosureToCapture(evidence, [], binding, source.hashes)
      : bindSourceClosureToCapture(evidence, source.envelope.capture.files, binding);
  if (bound.binding !== 'verified' && bound.status !== 'failed')
    return {
      ...bound,
      status: bound.binding === 'changed' ? 'partial' : 'unavailable',
      reason: `source-binding-${bound.binding}`,
    };
  return bound;
}
