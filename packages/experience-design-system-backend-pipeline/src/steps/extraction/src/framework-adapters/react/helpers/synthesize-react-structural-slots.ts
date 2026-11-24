import type { RawComponentDefinition } from '../../../types/component.js';
import type { FunctionLike } from './resolve-component-function.js';
import type { Project } from 'ts-morph';

type ComponentWithFuncNode = RawComponentDefinition & {
  _funcNode?: FunctionLike;
};

export function synthesizeReactStructuralSlots(
  components: ComponentWithFuncNode[],
  _project: Project | undefined,
): void {
  for (const component of components) delete component._funcNode;
}
