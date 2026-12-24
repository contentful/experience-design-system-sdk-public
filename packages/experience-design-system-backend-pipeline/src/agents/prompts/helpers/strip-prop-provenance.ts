import type { RawPropDefinition } from '../../../steps/extraction/src/types/component.js';

export type PromptProp = Omit<RawPropDefinition, 'domAttribute' | 'omissionProof'> & {
  omissionProof?: Pick<NonNullable<RawPropDefinition['omissionProof']>, 'kind'>;
};

export function stripPropProvenance(prop: RawPropDefinition): PromptProp {
  const { domAttribute: _domAttribute, omissionProof, ...authorableProp } = prop;
  return omissionProof ? { ...authorableProp, omissionProof: { kind: omissionProof.kind } } : authorableProp;
}
