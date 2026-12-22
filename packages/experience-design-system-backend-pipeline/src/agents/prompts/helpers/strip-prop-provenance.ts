import type { RawPropDefinition } from '../../../steps/extraction/src/types/component.js';

export function stripPropProvenance(
  prop: RawPropDefinition,
): Omit<RawPropDefinition, 'domAttribute' | 'omissionProof'> {
  const { domAttribute: _domAttribute, omissionProof: _omissionProof, ...authorableProp } = prop;
  return authorableProp;
}
