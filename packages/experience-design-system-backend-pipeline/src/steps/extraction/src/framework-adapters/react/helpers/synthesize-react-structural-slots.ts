import type { RawComponentDefinition } from '../../../types/component.js';
import {
  collectTypePredicateTypeTexts,
  collectRuntimeTypeCheckComponentReferences,
  collectRenderedComponentReferences,
  collectArrayMapRenderComponentReferences,
} from '../../../helpers/evidence/structural-slot-evidence.js';
import {
  extractAllowedComponentsFromTypeText,
  type AllowedComponentsContext,
} from '../../../helpers/evidence/collect-allowed-component-names.js';
import type { FunctionLike } from './resolve-component-function.js';
import type { Project, SourceFile } from 'ts-morph';

type StructuralSlotEvidence = {
  typePredicateTypeTexts: string[];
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
  const evidenceByFile = new Map<SourceFile, Pick<StructuralSlotEvidence, 'typePredicateTypeTexts' | 'references'>>();
  const fileEvidence = (sourceFile: SourceFile) => {
    const cached = evidenceByFile.get(sourceFile);
    if (cached) return cached;
    const found = {
      typePredicateTypeTexts: collectTypePredicateTypeTexts(sourceFile),
      references: collectRuntimeTypeCheckComponentReferences(sourceFile),
    };
    evidenceByFile.set(sourceFile, found);
    return found;
  };

  for (const component of components) {
    const funcNode = component._funcNode;
    delete component._funcNode;
    if (!funcNode) continue;
    const propTypesByName = new Map(component.props.map((prop) => [prop.name, prop.type]));
    const arrayMapReferences = collectArrayMapRenderComponentReferences(funcNode, component.name, propTypesByName);
    const { typePredicateTypeTexts, references: fileReferences } = fileEvidence(funcNode.getSourceFile());
    const references = new Set([
      ...fileReferences,
      ...collectRenderedComponentReferences(funcNode, component.name),
      ...arrayMapReferences,
    ]);
    if (references.size > 0 || typePredicateTypeTexts.length > 0)
      component._structuralSlotEvidence = {
        typePredicateTypeTexts,
        references: [...references].sort(),
        arrayMapReferences,
      };
  }
}

export function applyReactStructuralSlotEvidence(
  components: ComponentWithStructuralEvidence[],
  lookup: AllowedComponentsContext,
): void {
  for (const component of components) {
    const evidence = component._structuralSlotEvidence;
    delete component._structuralSlotEvidence;
    if (!evidence) continue;
    const arrayMapReferences = evidence.arrayMapReferences.filter((name) => lookup.componentNames.has(name));
    if (arrayMapReferences.length > 0 && component.slots.length === 0) {
      component.slots.push({ name: 'children', isDefault: true, structuralAllowedComponents: arrayMapReferences });
      continue;
    }
    const references = new Set([
      ...evidence.typePredicateTypeTexts.flatMap((text) => extractAllowedComponentsFromTypeText(text, lookup)),
      ...evidence.references.filter((name) => lookup.componentNames.has(name)),
    ]);
    if (references.size === 0) continue;
    for (const slot of component.slots) {
      if (slot.allowedComponents && slot.allowedComponents.length > 0) continue;
      slot.structuralAllowedComponents = [...references].sort();
    }
  }
}
