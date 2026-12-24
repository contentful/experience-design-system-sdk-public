import { Node, type ParameterDeclaration, type Symbol as MorphSymbol, type Type } from 'ts-morph';
import { shouldBeSlot } from '../../../helpers/evidence/slot-detection.js';
import type { RawPropDefinition, RawSlotDefinition } from '../../../types/component.js';
import { getTypeReferenceName } from '../../shared/helpers/tsx-node-utils.js';
import { reactElementDeclaration } from '../../../candidates/renderable-source-contract.js';

const REACT_ELEMENT_GENERIC_TEST = /(?:React\.)?ReactElement\s*<\s*[A-Za-z_$][\w$.]*/;
const FC_TYPE_NAMES = new Set(['FC', 'FunctionComponent', 'VFC', 'VoidFunctionComponent']);

type GuessedSlot = RawSlotDefinition & { _rawTypeText?: string };

export type RenderPropSlot = { propName: string; slotName: string };

function isRenderProp(property: MorphSymbol): boolean {
  if (!property.getName().startsWith('render')) return false;
  const declaration = property.getValueDeclaration() ?? property.getDeclarations()[0];
  if (!declaration) return false;
  const callSignatures = property.getTypeAtLocation(declaration).getCallSignatures();
  if (callSignatures.length === 0) return false;
  return /ReactNode|ReactElement|JSX\.Element|Element/.test(callSignatures[0]!.getReturnType().getText());
}

export function collectRenderPropSlots(propsType: Type): RenderPropSlot[] {
  return propsType
    .getProperties()
    .filter((property) => property.getName() !== 'children' && isRenderProp(property))
    .map((property) => {
      const slotName = property.getName().replace(/^render/, '');
      return { propName: property.getName(), slotName: slotName.charAt(0).toLowerCase() + slotName.slice(1) };
    });
}

function isElementType(type: Type): boolean {
  const parts = (type.isUnion() ? type.getUnionTypes() : [type]).filter(
    (part) => !part.isNull() && !part.isUndefined(),
  );
  return (
    parts.length > 0 && parts.every((part) => reactElementDeclaration(part.getArrayElementType() ?? part) !== undefined)
  );
}

export function collectElementPropNames(propsType: Type): Set<string> {
  return new Set(
    propsType
      .getProperties()
      .filter((property) => {
        const declaration = property.getValueDeclaration() ?? property.getDeclarations()[0];
        return declaration && isElementType(property.getTypeAtLocation(declaration));
      })
      .map((property) => property.getName()),
  );
}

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
  renderPropSlots: readonly RenderPropSlot[],
  elementPropNames: ReadonlySet<string> = new Set(),
): { props: RawPropDefinition[]; slots: GuessedSlot[] } {
  const slots: GuessedSlot[] = [
    ...(hasChildren ? [{ name: 'children', isDefault: true }] : []),
    ...renderPropSlots.map(({ slotName }) => ({ name: slotName, isDefault: false })),
  ]
    .filter((slot, index, all) => all.findIndex((other) => other.name === slot.name) === index)
    .sort((a, b) => a.name.localeCompare(b.name));
  const slotNames = new Set(slots.map((slot) => slot.name));
  const renderPropNames = new Set(renderPropSlots.map(({ propName }) => propName));
  for (const prop of props) {
    if (slotNames.has(prop.name) || renderPropNames.has(prop.name)) continue;
    const isElementSlot = REACT_ELEMENT_GENERIC_TEST.test(prop.type) || elementPropNames.has(prop.name);
    if (!isElementSlot && !shouldBeSlot(prop.name, prop.type)) continue;
    slots.push({
      name: prop.name,
      isDefault: prop.name === 'children',
      ...(isElementSlot ? { _rawTypeText: prop.type } : {}),
    });
    slotNames.add(prop.name);
  }
  const keptProps = props.filter(
    (prop) => !slotNames.has(prop.name) && !renderPropNames.has(prop.name) && prop.name !== 'children',
  );
  return { props: keptProps, slots };
}
