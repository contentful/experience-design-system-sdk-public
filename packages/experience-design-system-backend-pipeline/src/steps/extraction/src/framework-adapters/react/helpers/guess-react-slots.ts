import { Node, type ParameterDeclaration } from 'ts-morph';
import { shouldBeSlot } from '../../../helpers/evidence/slot-detection.js';
import type { RawPropDefinition, RawSlotDefinition } from '../../../types/component.js';
import { getTypeReferenceName } from '../../shared/helpers/tsx-node-utils.js';

const REACT_ELEMENT_GENERIC_TEST = /(?:React\.)?ReactElement\s*<\s*[A-Za-z_$][\w$.]*/;
const FC_TYPE_NAMES = new Set(['FC', 'FunctionComponent', 'VFC', 'VoidFunctionComponent']);

type GuessedSlot = RawSlotDefinition & { _rawTypeText?: string };

function wrapsChildren(typeNode: Node | undefined): boolean {
  if (!typeNode || !Node.isTypeReference(typeNode)) return false;
  const typeName = getTypeReferenceName(typeNode);
  if (typeName === 'PropsWithChildren') return true;
  if (typeName === 'ExpandProps') return wrapsChildren(typeNode.getTypeArguments()[0]);
  return false;
}

function forwardRefPropsTypeNode(param: ParameterDeclaration): Node | undefined {
  const fn = param.getParent();
  if (!Node.isArrowFunction(fn) && !Node.isFunctionExpression(fn)) return undefined;
  const call = fn.getParent();
  if (!Node.isCallExpression(call) || !/(^|\.)forwardRef$/.test(call.getExpression().getText())) return undefined;
  return call.getTypeArguments()[1];
}

function isTypedAsFunctionComponent(param: ParameterDeclaration): boolean {
  const fn = param.getParent();
  if (!Node.isArrowFunction(fn) && !Node.isFunctionExpression(fn)) return false;
  const declaration = fn.getParent();
  if (!Node.isVariableDeclaration(declaration)) return false;
  const typeNode = declaration.getTypeNode();
  if (!typeNode || !Node.isTypeReference(typeNode)) return false;
  return FC_TYPE_NAMES.has(getTypeReferenceName(typeNode) ?? '') && typeNode.getTypeArguments().length > 0;
}

export function declaresWrappedChildren(param: ParameterDeclaration): boolean {
  if (isTypedAsFunctionComponent(param)) return true;
  return wrapsChildren(param.getTypeNode() ?? forwardRefPropsTypeNode(param));
}

export function guessReactSlots(
  props: RawPropDefinition[],
  hasChildren: boolean,
): { props: RawPropDefinition[]; slots: GuessedSlot[] } {
  const slots: GuessedSlot[] = hasChildren ? [{ name: 'children', isDefault: true }] : [];
  const slotNames = new Set(slots.map((slot) => slot.name));
  for (const prop of props) {
    if (slotNames.has(prop.name)) continue;
    const isElementSlot = REACT_ELEMENT_GENERIC_TEST.test(prop.type);
    if (!isElementSlot && !shouldBeSlot(prop.name, prop.type)) continue;
    slots.push({
      name: prop.name,
      isDefault: prop.name === 'children',
      ...(isElementSlot ? { _rawTypeText: prop.type } : {}),
    });
    slotNames.add(prop.name);
  }
  return { props: props.filter((prop) => !slotNames.has(prop.name)), slots };
}
