import type { RawComponentDefinition } from '../../../steps/extraction/src/types/component.js';

export function withoutComponentFacts(components: RawComponentDefinition[]): RawComponentDefinition[] {
  return components.map(
    ({
      componentFacts: _facts,
      sourceCandidates: _candidates,
      sourceCandidateSources: _sources,
      factSchemaVersion: _version,
      ...component
    }) => component,
  );
}
