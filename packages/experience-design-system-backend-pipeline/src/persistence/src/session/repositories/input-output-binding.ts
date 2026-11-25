import {
  mapInputOutputLocations,
  type SourceInputOutputEvidence,
} from '../../../../steps/extraction/src/types/source-input-output.js';
import type { CompletedSourceEvidence } from './db.js';
import { createCapturedLocationBinder, type CapturedLocationBinder } from './captured-file-lookup.js';

export function validateSavedInputOutput(
  evidence: SourceInputOutputEvidence,
  source: CompletedSourceEvidence | { readiness: 'ready'; bindLocation: CapturedLocationBinder },
  componentBound: boolean,
): SourceInputOutputEvidence {
  let invalid = false;
  const bindLocation =
    source.readiness === 'ready' && 'bindLocation' in source
      ? source.bindLocation
      : createCapturedLocationBinder(source.readiness === 'ready' ? source.envelope.capture.files : []);
  const bound = mapInputOutputLocations(evidence, (location) => {
    const rebound = bindLocation(location);
    const binding = componentBound ? rebound.binding : 'unavailable';
    if (binding !== 'verified') invalid = true;
    return { ...rebound, binding };
  });
  return invalid
    ? {
        ...bound,
        coverage: 'partial',
        summaries: bound.summaries.map((summary) => ({
          ...summary,
          state: 'open',
          reasons: [...new Set([...summary.reasons, 'saved-flow-binding-unavailable'])],
        })),
      }
    : bound;
}
