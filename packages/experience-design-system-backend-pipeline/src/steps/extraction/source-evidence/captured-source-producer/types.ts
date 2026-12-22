import type { SourceCapture } from '../types.js';
import type { SharedSource } from '@contentful/experience-design-system-types';

export interface CapturedSourceProducerInput {
  capture: SourceCapture;
  observations: NonNullable<SharedSource['observations']>;
  candidateDigests?: Record<string, string>;
  signal?: AbortSignal;
}
