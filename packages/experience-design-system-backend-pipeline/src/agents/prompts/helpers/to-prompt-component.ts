import type { RawComponentDefinition } from '../../../steps/extraction/src/types/component.js';
import { stripPropProvenance } from './strip-prop-provenance.js';

export function toPromptComponent<T extends RawComponentDefinition>({
  sourceCandidates: _candidates,
  sourceCandidateSources: _sources,
  componentFacts: _facts,
  componentEvidenceReadStatus: _readStatus,
  ...component
}: T) {
  return { ...component, props: component.props.map(stripPropProvenance) };
}
