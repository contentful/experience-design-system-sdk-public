import ts from 'typescript';
import type { SharedSource } from '@contentful/experience-design-system-types';
import type { RawComponentDefinition } from '../steps/extraction/src/types/component.js';
import type { SourceFactLocation } from '../steps/extraction/src/candidates/types.js';
import { readCapturedSourceNode } from './captured-source-node.js';
import { countPreparation, preparationOperation } from '../profiling/preparation-counters.js';

export interface RuntimeInputOmissionProof {
  kind: 'optional-guarded-runtime-callback-v1';
  inputName: string;
  scope: 'editor-field-only';
  delivery: 'preserve-source-input-and-application-wiring';
  component: SourceFactLocation;
  declaration: SourceFactLocation;
  calls: Array<{ startOffset: number; endOffset: number }>;
}

function localContract(
  parameter: ts.ParameterDeclaration,
  ast: ts.SourceFile,
): ts.TypeLiteralNode | ts.InterfaceDeclaration | undefined {
  const type = parameter.type;
  if (type && ts.isTypeLiteralNode(type)) return type;
  if (!type || !ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName) || type.typeArguments?.length) return;
  const name = type.typeName.text;
  const matches = ast.statements.filter(
    (statement) =>
      (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && statement.name.text === name,
  );
  if (matches.length !== 1) return;
  const declaration = matches[0]!;
  if (ts.isInterfaceDeclaration(declaration)) {
    if (!declaration.typeParameters?.length && !declaration.heritageClauses?.length) return declaration;
  } else if (
    ts.isTypeAliasDeclaration(declaration) &&
    !declaration.typeParameters?.length &&
    ts.isTypeLiteralNode(declaration.type)
  )
    return declaration.type;
  return undefined;
}

function voidCallback(type: ts.TypeNode | undefined): boolean {
  if (!type) return false;
  if (ts.isParenthesizedTypeNode(type)) return voidCallback(type.type);
  return ts.isFunctionTypeNode(type) && !type.typeParameters?.length && type.type.kind === ts.SyntaxKind.VoidKeyword;
}

function intrinsicAttribute(node: ts.Node): boolean {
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
      (attribute) =>
        !ts.isJsxSpreadAttribute(attribute) &&
        !(ts.isJsxAttribute(attribute) && ts.isIdentifier(attribute.name) && attribute.name.text === 'is'),
    )
  );
}

type Handler = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration;
function handlerOf(node: ts.Node, owner: ts.FunctionDeclaration): Handler | undefined {
  for (let current = node.parent; current !== owner; current = current.parent) {
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current) || ts.isFunctionDeclaration(current))
      return current;
    if (!current.parent) return;
  }
  return undefined;
}

function handlerDelivery(handler: Handler, nodes: readonly ts.Node[]): boolean {
  if (intrinsicAttribute(handler)) return true;
  const variable = handler.parent;
  if (
    !ts.isVariableDeclaration(variable) ||
    variable.initializer !== handler ||
    !ts.isIdentifier(variable.name) ||
    !ts.isVariableDeclarationList(variable.parent) ||
    !(variable.parent.flags & ts.NodeFlags.Const)
  )
    return false;
  const references = nodes.filter(
    (node): node is ts.Identifier =>
      ts.isIdentifier(node) && node.text === variable.name.getText() && node !== variable.name,
  );
  return references.length > 0 && references.every(intrinsicAttribute);
}

function guardedCall(reference: ts.Node): ts.CallExpression | undefined {
  const call = reference.parent;
  if (!ts.isCallExpression(call) || call.expression !== reference || !ts.isExpressionStatement(call.parent)) return;
  if (call.questionDotToken) return call;
  const statement = call.parent;
  const block = statement.parent;
  const guard = ts.isBlock(block) && block.statements.length === 1 ? block.parent : block;
  if (
    ts.isIfStatement(guard) &&
    !guard.elseStatement &&
    (guard.thenStatement === statement || guard.thenStatement === block) &&
    guard.expression.getText() === reference.getText()
  )
    return call;
  return undefined;
}

function allowedGuard(reference: ts.Node): boolean {
  const guard = reference.parent;
  if (!ts.isIfStatement(guard) || guard.expression !== reference || guard.elseStatement) return false;
  const body = guard.thenStatement;
  const statement = ts.isBlock(body) && body.statements.length === 1 ? body.statements[0]! : body;
  return (
    ts.isExpressionStatement(statement) &&
    ts.isCallExpression(statement.expression) &&
    statement.expression.expression.getText() === reference.getText() &&
    !!guardedCall(statement.expression.expression)
  );
}

export function proveRuntimeInputOmissions(
  component: RawComponentDefinition,
  source: SharedSource | undefined,
  componentId?: string,
): RuntimeInputOmissionProof[] {
  const observations = component.componentFacts?.sourceObservations;
  const location = observations?.fieldSemantics?.source;
  if (
    !source ||
    source.extractionByteBinding === 'changed' ||
    !observations ||
    !location ||
    observations.componentDeclarationId !== observations.fieldSemantics?.componentDeclarationId ||
    location.canonicalPath !== component.sourcePath ||
    component.sourceEvidenceReadStatus !== 'available' ||
    component.componentEvidenceReadStatus !== 'available' ||
    !['react', 'next'].includes(component.framework)
  )
    return [];
  countPreparation('omissionScans');
  const file = preparationOperation('omission-file-scan', () =>
    source.files.filter((entry) => entry.canonicalPath === location.canonicalPath),
  );
  const owners = source.components.filter(
    (entry) =>
      entry.component === component.name &&
      entry.refs.some((ref) => ref.fileId === file[0]?.fileId && ref.role === 'definition' && !ref.partial),
  );
  if (
    file.length !== 1 ||
    owners.length !== 1 ||
    !owners[0]?.componentId ||
    (componentId !== undefined && owners[0].componentId !== componentId)
  )
    return [];
  const captured = readCapturedSourceNode(location, source.files, observations.limits, ts.isFunctionDeclaration);
  if (captured.status !== 'ready' || !ts.isFunctionDeclaration(captured.node)) return [];
  const { node: owner, source: ast } = captured;
  if (
    owner.parent !== ast ||
    owner.name?.text !== component.name ||
    !owner.body ||
    owner.parameters.length !== 1 ||
    owner.asteriskToken ||
    owner.typeParameters?.length ||
    !owner.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ||
    owner.modifiers.some((modifier) => modifier.kind !== ts.SyntaxKind.ExportKeyword)
  )
    return [];
  const parameter = owner.parameters[0]!;
  if (parameter.initializer || parameter.questionToken || parameter.dotDotDotToken || parameter.modifiers?.length)
    return [];
  const contract = localContract(parameter, ast);
  if (!contract) return [];
  const nodes: ts.Node[] = [];
  let bounded = true;
  const walk = (node: ts.Node, depth: number): void => {
    if (!bounded) return;
    if (nodes.length >= observations.limits.maxNodes || depth > observations.limits.maxDepth) {
      bounded = false;
      return;
    }
    nodes.push(node);
    ts.forEachChild(node, (child) => walk(child, depth + 1));
  };
  walk(ast, 0);
  if (!bounded) return [];
  if (
    nodes.some(
      (node) =>
        ts.isWithStatement(node) || (ts.isIdentifier(node) && ['eval', 'arguments', 'Function'].includes(node.text)),
    )
  )
    return [];
  if (
    nodes.some(
      (node) =>
        ts.isIdentifier(node) &&
        node.text === component.name &&
        node !== owner.name &&
        !(
          ts.isJsxOpeningElement(node.parent) ||
          ts.isJsxClosingElement(node.parent) ||
          ts.isJsxSelfClosingElement(node.parent)
        ),
    )
  )
    return [];
  const bodyNodes = nodes.filter(
    (node) => node.getStart(ast) >= owner.body!.getStart(ast) && node.getEnd() <= owner.body!.getEnd(),
  );
  const proofs: RuntimeInputOmissionProof[] = [];
  for (const candidate of component.sourceCandidates ?? []) {
    const fact = candidate.facts;
    if (candidate.keyPath.length !== 1 || !fact || fact.origin !== 'own' || fact.declaredRequired !== false) continue;
    const members = contract.members.filter(
      (member) =>
        ts.isPropertySignature(member) &&
        (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) &&
        member.name.text === candidate.name,
    );
    const member = members.length === 1 ? (members[0] as ts.PropertySignature) : undefined;
    if (
      !member?.questionToken ||
      !voidCallback(member.type) ||
      !fact.declarations.length ||
      fact.declarations.some(
        (entry) =>
          entry.binding !== 'verified' ||
          entry.canonicalPath !== ast.fileName ||
          entry.textHash !== location.textHash ||
          entry.startOffset !== member.getStart(ast) ||
          entry.endOffset !== member.getEnd(),
      )
    )
      continue;
    let references: ts.Node[];
    if (ts.isObjectBindingPattern(parameter.name)) {
      const bindings = parameter.name.elements.filter(
        (entry) =>
          !entry.dotDotDotToken && (entry.propertyName?.getText(ast) ?? entry.name.getText(ast)) === candidate.name,
      );
      const binding = bindings.length === 1 ? bindings[0] : undefined;
      if (!binding || !ts.isIdentifier(binding.name) || binding.initializer) continue;
      const name = binding.name.text;
      references = bodyNodes.filter((entry) => ts.isIdentifier(entry) && entry.text === name);
    } else if (ts.isIdentifier(parameter.name)) {
      const name = parameter.name.text;
      const roots = bodyNodes.filter((entry): entry is ts.Identifier => ts.isIdentifier(entry) && entry.text === name);
      if (roots.some((entry) => !ts.isPropertyAccessExpression(entry.parent) || entry.parent.expression !== entry))
        continue;
      references = roots
        .map((entry) => entry.parent)
        .filter((entry) => ts.isPropertyAccessExpression(entry) && entry.name.text === candidate.name);
    } else continue;
    if (!references.length) continue;
    const calls: RuntimeInputOmissionProof['calls'] = [];
    let admitted = true;
    for (const reference of references) {
      const handler = handlerOf(reference, owner);
      if (!handler || !handlerDelivery(handler, bodyNodes)) {
        admitted = false;
        break;
      }
      const call = guardedCall(reference);
      if (call) calls.push({ startOffset: call.getStart(ast), endOffset: call.getEnd() });
      else if (!allowedGuard(reference)) {
        admitted = false;
        break;
      }
    }
    if (admitted && calls.length)
      proofs.push({
        kind: 'optional-guarded-runtime-callback-v1',
        inputName: candidate.name,
        scope: 'editor-field-only',
        delivery: 'preserve-source-input-and-application-wiring',
        component: location,
        declaration: fact.declarations[0]!,
        calls,
      });
  }
  return proofs;
}
