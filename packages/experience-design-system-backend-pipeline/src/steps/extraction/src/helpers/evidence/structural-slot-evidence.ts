import {
  Node,
  SyntaxKind,
  type FunctionDeclaration,
  type ArrowFunction,
  type FunctionExpression,
  type SourceFile,
} from 'ts-morph';
import { isIntrinsicJsxElement } from '../../framework-adapters/shared/helpers/tsx-node-utils.js';

type FunctionLike = FunctionDeclaration | ArrowFunction | FunctionExpression;

export function collectTypePredicateTypeTexts(sourceFile: SourceFile): string[] {
  const found = new Set<string>();
  const candidates: FunctionLike[] = [
    ...sourceFile.getDescendantsOfKind(SyntaxKind.FunctionDeclaration),
    ...sourceFile.getDescendantsOfKind(SyntaxKind.ArrowFunction),
    ...sourceFile.getDescendantsOfKind(SyntaxKind.FunctionExpression),
  ];

  for (const fn of candidates) {
    const returnTypeNode = fn.getReturnTypeNode();
    if (!returnTypeNode || !Node.isTypePredicate(returnTypeNode)) continue;
    const assertedTypeNode = returnTypeNode.getTypeNode();
    if (!assertedTypeNode) continue;
    found.add(assertedTypeNode.getText());
  }

  return [...found].sort();
}

export function collectRuntimeTypeCheckComponentReferences(sourceFile: SourceFile): string[] {
  const found = new Set<string>();
  const localBindings = collectLocallyBoundNames(sourceFile);

  for (const binary of sourceFile.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    const operator = binary.getOperatorToken().getText();
    if (operator !== '===' && operator !== '==') continue;

    const left = binary.getLeft();
    const right = binary.getRight();

    const candidateFromTypeAccess = (typeAccessSide: Node, otherSide: Node): string | undefined => {
      if (!Node.isPropertyAccessExpression(typeAccessSide) || typeAccessSide.getName() !== 'type') return undefined;
      if (!Node.isIdentifier(otherSide) && !Node.isPropertyAccessExpression(otherSide)) return undefined;

      const name = otherSide.getText().split('.').pop();
      if (!name) return undefined;

      const baseIdentifier = Node.isPropertyAccessExpression(otherSide) ? otherSide.getExpression() : otherSide;
      if (!Node.isIdentifier(baseIdentifier) || !localBindings.has(baseIdentifier.getText())) return undefined;

      return name;
    };

    const match = candidateFromTypeAccess(left, right) ?? candidateFromTypeAccess(right, left);
    if (match) found.add(match);
  }

  return [...found].sort();
}

function collectLocallyBoundNames(sourceFile: SourceFile): Set<string> {
  const names = new Set<string>();
  for (const imp of sourceFile.getImportDeclarations()) {
    const defaultImport = imp.getDefaultImport();
    if (defaultImport) names.add(defaultImport.getText());
    const namespaceImport = imp.getNamespaceImport();
    if (namespaceImport) names.add(namespaceImport.getText());
    for (const named of imp.getNamedImports()) {
      names.add((named.getAliasNode() ?? named.getNameNode()).getText());
    }
  }
  for (const decl of sourceFile.getVariableDeclarations()) names.add(decl.getName());
  for (const decl of sourceFile.getFunctions()) {
    const declName = decl.getName();
    if (declName) names.add(declName);
  }
  return names;
}

export function collectRenderedComponentReferences(funcNode: FunctionLike, ownComponentName: string): string[] {
  const found = new Set<string>();
  const jsxElements = [
    ...funcNode.getDescendantsOfKind(SyntaxKind.JsxSelfClosingElement),
    ...funcNode.getDescendantsOfKind(SyntaxKind.JsxOpeningElement),
  ];

  for (const jsxElement of jsxElements) {
    const tagName = jsxElement.getTagNameNode().getText();
    if (isIntrinsicJsxElement(tagName)) continue;
    if (tagName === ownComponentName) continue;
    found.add(tagName);
  }

  return [...found].sort();
}

export function collectArrayMapRenderComponentReferences(
  funcNode: FunctionLike,
  ownComponentName: string,
  propTypesByName: ReadonlyMap<string, string>,
): string[] {
  const found = new Set<string>();
  const propNames = new Set(propTypesByName.keys());

  const renderCountByComponent = new Map<string, number>();
  const bumpRenderCount = (name: string): void => {
    renderCountByComponent.set(name, (renderCountByComponent.get(name) ?? 0) + 1);
  };
  for (const jsxElement of [
    ...funcNode.getDescendantsOfKind(SyntaxKind.JsxSelfClosingElement),
    ...funcNode.getDescendantsOfKind(SyntaxKind.JsxOpeningElement),
  ]) {
    const tagName = jsxElement.getTagNameNode().getText();
    if (isIntrinsicJsxElement(tagName)) continue;
    if (tagName === ownComponentName) continue;
    bumpRenderCount(tagName);
  }

  for (const callExpr of funcNode.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = callExpr.getExpression();
    if (!Node.isPropertyAccessExpression(callee)) continue;
    if (callee.getName() !== 'map') continue;

    const receiver = callee.getExpression();
    if (!Node.isIdentifier(receiver)) continue;
    const propName = receiver.getText();
    if (!propNames.has(propName)) continue;

    const propTypeText = propTypesByName.get(propName) ?? '';
    if (isJsxCarryingTypeText(propTypeText)) continue;

    const [callbackArg] = callExpr.getArguments();
    if (!callbackArg) continue;
    if (!Node.isArrowFunction(callbackArg) && !Node.isFunctionExpression(callbackArg)) continue;

    const returnedJsxTag = getReturnedJsxTagName(callbackArg);
    if (!returnedJsxTag) continue;
    if (returnedJsxTag === ownComponentName) continue;

    const totalRenders = renderCountByComponent.get(returnedJsxTag) ?? 0;
    if (totalRenders !== 1) continue;

    found.add(returnedJsxTag);
  }

  return [...found].sort();
}

function getReturnedJsxTagName(callback: ArrowFunction | FunctionExpression): string | undefined {
  const body = callback.getBody();
  const jsxNode = unwrapReturnedJsx(body);
  if (!jsxNode) return undefined;

  if (Node.isJsxSelfClosingElement(jsxNode) || Node.isJsxOpeningElement(jsxNode)) {
    return jsxNode.getTagNameNode().getText();
  }
  if (Node.isJsxElement(jsxNode)) {
    return jsxNode.getOpeningElement().getTagNameNode().getText();
  }
  return undefined;
}

function unwrapReturnedJsx(bodyOrExpr: Node): Node | undefined {
  if (
    Node.isJsxElement(bodyOrExpr) ||
    Node.isJsxSelfClosingElement(bodyOrExpr) ||
    Node.isJsxOpeningElement(bodyOrExpr)
  ) {
    return bodyOrExpr;
  }
  if (Node.isJsxFragment(bodyOrExpr)) {
    return unwrapSingleJsxChildOfFragment(bodyOrExpr);
  }
  if (Node.isParenthesizedExpression(bodyOrExpr)) {
    return unwrapReturnedJsx(bodyOrExpr.getExpression());
  }

  if (Node.isBlock(bodyOrExpr)) {
    const returns = bodyOrExpr.getStatements().filter(Node.isReturnStatement);
    if (returns.length !== 1) return undefined;
    const expr = returns[0].getExpression();
    if (!expr) return undefined;
    return unwrapReturnedJsx(expr);
  }

  return undefined;
}

function unwrapSingleJsxChildOfFragment(fragment: Node): Node | undefined {
  if (!Node.isJsxFragment(fragment)) return undefined;
  const jsxChildren = fragment
    .getJsxChildren()
    .filter((child) => Node.isJsxElement(child) || Node.isJsxSelfClosingElement(child));
  if (jsxChildren.length !== 1) return undefined;
  return jsxChildren[0];
}

const JSX_CARRYING_TYPE_TOKENS = ['ReactNode', 'ReactElement', 'JSX.Element'];

function isJsxCarryingTypeText(typeText: string): boolean {
  for (const token of JSX_CARRYING_TYPE_TOKENS) {
    if (typeText.includes(token)) return true;
  }
  return false;
}
