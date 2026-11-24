import { mapSourceObservationLocations } from '../../../../steps/extraction/src/component-facts/map-source-observation-locations.js';
import type { SourceFactLocation } from '../../../../steps/extraction/src/candidates/types.js';
import type { ComponentFacts } from '../../../../steps/extraction/src/types/component-facts.js';
import type { ComponentSourceObservationCollection } from '../../../../steps/extraction/src/types/component-source-observations.js';
import { fieldReplayIdentity, type SourceFieldReplay } from '../../../../steps/extraction/src/types/field-replay.js';
import type { SourceFieldSemantics } from '../../../../steps/extraction/src/types/field-semantics.js';
import type { SourceInputOutputEvidence } from '../../../../steps/extraction/src/types/source-input-output.js';
import type { SourceReferenceIndex } from '../../../../steps/extraction/src/types/source-references.js';
import { readComponentFactsJson, type ComponentFactsRead } from './component-facts-validation.js';

const UNCAPTURED_SOURCE_REASON = 'saved-source-envelope-unavailable';

function unavailableLocation(location: SourceFactLocation): SourceFactLocation {
  return { ...location, fileId: null, binding: 'unavailable' };
}

function withheldFieldReplay(semantics: SourceFieldSemantics): SourceFieldSemantics {
  const certificate = semantics.relationalReplay;
  if (!certificate) return semantics;
  const reason = 'paired-replay-unavailable';
  const withheld: SourceFieldReplay = {
    ...certificate,
    status: 'unavailable',
    results: certificate.results.map((result) => ({
      ...result,
      valueComparison: { left: null, right: null },
      omissionComparison: { left: null, right: null },
      valueIndependence: { status: 'unknown', premises: [], reasons: [reason] },
      omissionSafety: { status: 'unknown', premises: [], reasons: [reason] },
      reasons: [...new Set([...result.reasons, reason])],
    })),
  };
  withheld.identity = fieldReplayIdentity(withheld);
  return { ...semantics, relationalReplay: withheld };
}

function withheldInputOutput(evidence: SourceInputOutputEvidence, original: SourceInputOutputEvidence) {
  if (!hasLocation(original)) return evidence;
  return {
    ...evidence,
    coverage: 'partial' as const,
    summaries: evidence.summaries.map((summary) => ({
      ...summary,
      state: 'open' as const,
      reasons: [...new Set([...summary.reasons, 'saved-flow-binding-unavailable'])],
    })),
  };
}

function withheldReferences(index: SourceReferenceIndex, original: SourceReferenceIndex): SourceReferenceIndex {
  if (!hasLocation(original)) return index;
  const reason = 'saved-reference-binding-unavailable';
  return {
    ...index,
    coverage: 'partial',
    summaries: index.summaries.map((summary) => ({
      ...summary,
      reasons: [...new Set([...summary.reasons, reason])],
    })),
    omissions: [...index.omissions, { reason, location: null, count: 1 }],
  };
}

function hasLocation(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if ('binding' in value && 'canonicalPath' in value) return true;
  return Object.values(value).some(hasLocation);
}

function withheldObservations(collection: ComponentSourceObservationCollection): ComponentSourceObservationCollection {
  const mapped = mapSourceObservationLocations(collection, unavailableLocation);
  return {
    ...mapped,
    ...(mapped.fieldSemantics ? { fieldSemantics: withheldFieldReplay(mapped.fieldSemantics) } : {}),
    ...(mapped.inputOutput && collection.inputOutput
      ? {
          inputOutput: withheldInputOutput(mapped.inputOutput, collection.inputOutput),
        }
      : {}),
    ...(mapped.referenceIndex && collection.referenceIndex
      ? {
          referenceIndex: withheldReferences(mapped.referenceIndex, collection.referenceIndex),
        }
      : {}),
  };
}

function withheldCapturedClaims(facts: ComponentFacts): ComponentFacts {
  return {
    ...facts,
    ...(facts.sourceClosure
      ? {
          sourceClosure: {
            ...facts.sourceClosure,
            status: 'unavailable',
            binding: 'unavailable',
            reason: UNCAPTURED_SOURCE_REASON,
            nodes: facts.sourceClosure.nodes.map((node) => ({
              ...node,
              location: { ...node.location, binding: 'unavailable' },
            })),
          },
        }
      : {}),
    ...(facts.sourceObservations ? { sourceObservations: withheldObservations(facts.sourceObservations) } : {}),
  };
}

export function readSavedComponentFacts(payload: string | null): ComponentFactsRead {
  const read = readComponentFactsJson(payload);
  if (read.status !== 'available' || !read.facts) return read;
  if (!read.facts.sourceClosure && !read.facts.sourceObservations) return read;
  return { ...read, facts: withheldCapturedClaims(read.facts) };
}
