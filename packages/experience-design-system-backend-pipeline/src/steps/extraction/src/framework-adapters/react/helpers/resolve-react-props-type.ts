import type { Node, ParameterDeclaration } from 'ts-morph';

export function resolvePropsType(param: ParameterDeclaration): {
  type: import('ts-morph').Type;
  typeNode: Node;
  suppressProps: boolean;
} {
  return {
    type: param.getType(),
    typeNode: param.getTypeNode() ?? param,
    suppressProps: false,
  };
}
