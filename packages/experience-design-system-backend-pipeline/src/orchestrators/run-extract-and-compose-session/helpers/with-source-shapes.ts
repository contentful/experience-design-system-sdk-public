import type { RawComponentDefinition } from '../../../steps/extraction/src/types/component.js';

export function withSourceShapes(components: RawComponentDefinition[]): RawComponentDefinition[] {
  return components.map((component) => {
    const shapes = new Map(
      (component.sourceCandidates ?? []).flatMap((candidate) => {
        const shape = candidate.facts?.advisoryShape;
        return shape && (shape.$type === 'record' || shape.$type === 'array') ? [[candidate.name, shape] as const] : [];
      }),
    );
    if (shapes.size === 0) return component;
    return {
      ...component,
      props: component.props.map((prop) => {
        const sourceShape = shapes.get(prop.name);
        return sourceShape ? { ...prop, sourceShape } : prop;
      }),
    };
  });
}
