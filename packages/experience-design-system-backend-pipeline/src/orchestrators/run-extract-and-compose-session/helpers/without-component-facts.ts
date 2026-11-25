import type { RawComponentDefinition } from '../../../steps/extraction/src/types/component.js';

export function withoutComponentFacts(components: RawComponentDefinition[]): RawComponentDefinition[] {
  return components.map(({ componentFacts: _facts, ...component }) => component);
}
