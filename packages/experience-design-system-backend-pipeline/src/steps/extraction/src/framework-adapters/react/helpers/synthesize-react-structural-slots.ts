import type { RawComponentDefinition } from '../../../types/component.js';
import {
  collectTypePredicateComponentReferences,
  collectRuntimeTypeCheckComponentReferences,
  collectRenderedComponentReferences,
  collectArrayMapRenderComponentReferences,
} from '../../../helpers/evidence/structural-slot-evidence.js';
import { buildComponentLookupMaps } from '../../shared/helpers/build-component-lookup-maps.js';
import type { FunctionLike } from './resolve-component-function.js';
import type { Project, SourceFile } from 'ts-morph';

type StructuralSlotEvidence = {
  references: string[];
  arrayMapReferences: string[];
};

type ComponentWithStructuralEvidence = RawComponentDefinition & {
  _funcNode?: FunctionLike;
  _structuralSlotEvidence?: StructuralSlotEvidence;
};

export function synthesizeReactStructuralSlots(
  components: ComponentWithStructuralEvidence[],
  _project: Project | undefined,
): void {
  const ctx = buildComponentLookupMaps(components);
  const referencesByFile = new Map<SourceFile, string[]>();
  const fileReferences = (sourceFile: SourceFile): string[] => {
    const cached = referencesByFile.get(sourceFile);
    if (cached) return cached;
    const found = new Set([
      ...collectTypePredicateComponentReferences(sourceFile, ctx),
      ...collectRuntimeTypeCheckComponentReferences(sourceFile, ctx.componentNames),
    ]);
    const names = [...found].sort();
    referencesByFile.set(sourceFile, names);
    return names;
  };

  for (const component of components) {
    const funcNode = component._funcNode;
    delete component._funcNode;
    if (!funcNode) continue;
    const propTypesByName = new Map(component.props.map((prop) => [prop.name, prop.type]));
    const arrayMapReferences = collectArrayMapRenderComponentReferences(
      funcNode,
      ctx.componentNames,
      component.name,
      propTypesByName,
    );
    const references = new Set([
      ...fileReferences(funcNode.getSourceFile()),
      ...collectRenderedComponentReferences(funcNode, ctx.componentNames, component.name),
      ...arrayMapReferences,
    ]);
    if (references.size > 0)
      component._structuralSlotEvidence = { references: [...references].sort(), arrayMapReferences };
  }
}

export function applyReactStructuralSlotEvidence(components: ComponentWithStructuralEvidence[]): void {
  for (const component of components) {
    const evidence = component._structuralSlotEvidence;
    delete component._structuralSlotEvidence;
    if (!evidence) continue;
    if (evidence.arrayMapReferences.length > 0 && component.slots.length === 0) {
      component.slots.push({
        name: 'children',
        isDefault: true,
        structuralAllowedComponents: [...evidence.arrayMapReferences].sort(),
      });
      continue;
    }
    for (const slot of component.slots) {
      if (slot.allowedComponents && slot.allowedComponents.length > 0) continue;
      slot.structuralAllowedComponents = [...evidence.references];
    }
  }
}
