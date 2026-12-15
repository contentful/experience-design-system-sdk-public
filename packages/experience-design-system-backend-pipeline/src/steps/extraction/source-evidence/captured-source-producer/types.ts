import type { SourceCapture } from '../types.js';
import type { SessionSourceEnvelope } from '../../../../persistence/src/session/repositories/db.js';

export interface CapturedSourceProducerInput {
  capture: SourceCapture;
  observations: SessionSourceEnvelope['observations'];
  candidateDigests?: Record<string, string>;
  expectedLogicalDigest?: string;
  signal?: AbortSignal;
}
