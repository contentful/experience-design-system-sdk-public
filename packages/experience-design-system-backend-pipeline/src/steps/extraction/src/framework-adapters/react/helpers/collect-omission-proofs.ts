import ts from 'typescript';
import type { OmissionProof } from '../../../types/omission-proof.js';
import type { SourceFactLocation } from '../../../candidates/types.js';
import { sourceTextLocation } from '../../../candidates/source-location.js';

type Callable = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;

const isCallable = (node: ts.Node): node is Callable =>
  ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node);

function isNamePosition(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (
    ((ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isJsxAttribute(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent)) &&
      parent.name === node) ||
    (ts.isBindingElement(parent) && parent.propertyName === node) ||
    (ts.isQualifiedName(parent) && parent.right === node)
  );
}

function intrinsicAttributeValue(node: ts.Node): boolean {
  const expression = node.parent;
  if (!ts.isJsxExpression(expression) || expression.expression !== node || !ts.isJsxAttribute(expression.parent))
    return false;
  const element = expression.parent.parent.parent;
  return (
    (ts.isJsxOpeningElement(element) || ts.isJsxSelfClosingElement(element)) &&
    ts.isIdentifier(element.tagName) &&
    /^[a-z]/.test(element.tagName.text) &&
    !element.tagName.text.includes('-') &&
    element.attributes.properties.every(
      (attribute) => ts.isJsxAttribute(attribute) && !(ts.isIdentifier(attribute.name) && attribute.name.text === 'is'),
    )
  );
}

function intrinsicHandlerValue(node: ts.Node): boolean {
  if (!intrinsicAttributeValue(node)) return false;
  const attribute = node.parent.parent as ts.JsxAttribute;
  return /^on[A-Z]/.test(attribute.name.getText());
}

function voidCallback(checker: ts.TypeChecker, symbol: ts.Symbol, location: ts.Node): boolean {
  const signatures = checker
    .getNonNullableType(checker.getTypeOfSymbolAtLocation(symbol, location))
    .getCallSignatures();
  return (
    signatures.length > 0 &&
    signatures.every(
      (signature) =>
        !signature.typeParameters?.length &&
        (checker.getReturnTypeOfSignature(signature).flags & ts.TypeFlags.Void) !== 0,
    )
  );
}

function guardedCall(reference: ts.Node): ts.CallExpression | undefined {
  const call = reference.parent;
  if (!ts.isCallExpression(call) || call.expression !== reference) return;
  const conciseBody = ts.isArrowFunction(call.parent) && call.parent.body === call;
  if (call.questionDotToken && (conciseBody || ts.isExpressionStatement(call.parent))) return call;
  if (!ts.isExpressionStatement(call.parent)) return;
  const statement = call.parent;
  const guard =
    ts.isBlock(statement.parent) && statement.parent.statements.length === 1
      ? statement.parent.parent
      : statement.parent;
  return ts.isIfStatement(guard) &&
    !guard.elseStatement &&
    (guard.thenStatement === statement || guard.thenStatement === statement.parent) &&
    guard.expression.getText() === reference.getText()
    ? call
    : undefined;
}

function guardOnly(reference: ts.Node): boolean {
  const guard = reference.parent;
  if (!ts.isIfStatement(guard) || guard.expression !== reference || guard.elseStatement) return false;
  const body = guard.thenStatement;
  const statement = ts.isBlock(body) && body.statements.length === 1 ? body.statements[0]! : body;
  return (
    ts.isExpressionStatement(statement) &&
    ts.isCallExpression(statement.expression) &&
    statement.expression.expression.getText() === reference.getText() &&
    guardedCall(statement.expression.expression) !== undefined
  );
}

export function collectOmissionProofs(
  component: Callable,
  contract: ts.Type,
  checker: ts.TypeChecker,
): Map<string, OmissionProof> {
  const proofs = new Map<string, OmissionProof>();
  const parameter = component.parameters[0];
  if (!parameter || !component.body || parameter.dotDotDotToken || parameter.initializer) return proofs;
  const ast = component.getSourceFile();
  const locate = (node: ts.Node): SourceFactLocation => {
    const startOffset = node.getStart(ast);
    const endOffset = node.getEnd();
    const line = (offset: number) => ast.getLineAndCharacterOfPosition(offset).line + 1;
    return sourceTextLocation(ast.fileName, ast.text, {
      startLine: line(startOffset),
      endLine: line(endOffset),
      startOffset,
      endOffset,
    });
  };
  const callbacks = contract.getProperties().flatMap((symbol) => {
    const declaration = symbol.declarations?.length === 1 ? symbol.declarations[0] : undefined;
    return declaration &&
      ts.isPropertySignature(declaration) &&
      declaration.questionToken &&
      symbol.flags & ts.SymbolFlags.Optional &&
      voidCallback(checker, symbol, component)
      ? [symbol.getName()]
      : [];
  });
  if (!callbacks.length) return proofs;

  const references = new Map<string, ts.Identifier[]>();
  let opaque = false;
  const visit = (node: ts.Node): void => {
    if (ts.isWithStatement(node)) opaque = true;
    else if (ts.isIdentifier(node) && !isNamePosition(node)) {
      if (['arguments', 'eval', 'Function'].includes(node.text)) opaque = true;
      const list = references.get(node.text);
      if (list) list.push(node);
      else references.set(node.text, [node]);
    }
    ts.forEachChild(node, visit);
  };
  visit(component);
  if (opaque) return proofs;

  const constReferences = (handler: Callable): ts.Identifier[] | undefined => {
    const variable = handler.parent;
    if (
      !ts.isVariableDeclaration(variable) ||
      variable.initializer !== handler ||
      !ts.isIdentifier(variable.name) ||
      !(variable.parent.flags & ts.NodeFlags.Const)
    )
      return undefined;
    return references.get(variable.name.text)?.filter((node) => node !== variable.name);
  };
  const handlerOf = (node: ts.Node): Callable | undefined => {
    for (let current = node.parent; current !== component; current = current.parent)
      if (isCallable(current)) return current;
    return undefined;
  };
  const runsInside = (handler: Callable | undefined, seen = new Set<Callable>()): boolean => {
    if (!handler) return true;
    if (intrinsicAttributeValue(handler)) return true;
    if (seen.has(handler)) return false;
    seen.add(handler);
    const uses = constReferences(handler);
    return (
      !!uses?.length &&
      uses.every(
        (use) =>
          intrinsicAttributeValue(use) ||
          (ts.isCallExpression(use.parent) && use.parent.expression === use && runsInside(handlerOf(use), seen)),
      )
    );
  };
  const runtimeCallbackCalls = (uses: readonly ts.Node[] | undefined): SourceFactLocation[] | undefined => {
    if (!uses) return undefined;
    const calls: SourceFactLocation[] = [];
    for (const use of uses) {
      if (intrinsicHandlerValue(use)) {
        calls.push(locate(use));
        continue;
      }
      if (!runsInside(handlerOf(use))) return undefined;
      const call = guardedCall(use);
      if (call) calls.push(locate(call));
      else if (!guardOnly(use)) return undefined;
    }
    return calls.length ? calls : undefined;
  };
  const binding = parameter.name;
  let usesOf: (name: string) => ts.Node[] | undefined;
  if (ts.isIdentifier(binding)) {
    const roots = references.get(binding.text)?.filter((node) => node !== binding) ?? [];
    if (roots.some((root) => !ts.isPropertyAccessExpression(root.parent) || root.parent.expression !== root))
      return proofs;
    usesOf = (name) =>
      roots.flatMap((root) => {
        const access = root.parent as ts.PropertyAccessExpression;
        return access.name.text === name ? [access] : [];
      });
  } else if (ts.isObjectBindingPattern(binding)) {
    if (binding.elements.some((entry) => entry.propertyName && !ts.isIdentifier(entry.propertyName))) return proofs;
    usesOf = (name) => {
      const elements = binding.elements.filter(
        (entry) => !entry.dotDotDotToken && (entry.propertyName ?? entry.name).getText(ast) === name,
      );
      const element = elements.length === 1 ? elements[0]! : undefined;
      if (!element || !ts.isIdentifier(element.name) || element.initializer) return undefined;
      const local = element.name;
      return references.get(local.text)?.filter((node) => node !== local);
    };
  } else return proofs;

  for (const name of callbacks) {
    const calls = runtimeCallbackCalls(usesOf(name));
    if (calls) proofs.set(name, { kind: 'runtime-callback', calls });
  }
  return proofs;
}
