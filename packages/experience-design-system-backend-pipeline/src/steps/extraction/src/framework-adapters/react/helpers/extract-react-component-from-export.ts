import { profileImportSync } from '../../../../../../profiling/import-profile.js';
import { Node, type SourceFile } from 'ts-morph';
import {
  collectComponentSourceObservations,
  type ComponentSourceObservationOptions,
} from '../../../component-facts/collect-component-source-observations.js';
import { assembleComponentFacts } from '../../../component-facts/assemble-component-facts.js';
import type { ComponentFactCollectors } from '../../../types/component-facts.js';
import type { RawComponentDefinition, RawPropDefinition } from '../../../types/component.js';
import { collectPropDataflow, getComponentIdentity, type PropForwardingEdge } from './collect-prop-dataflow.js';
import { resolveBestFunctionNode, type FunctionLike } from './resolve-component-function.js';
import { extractPropsFromType } from './extract-react-props-from-type.js';
import {
  getSyntheticDomAttributeProps,
  hasSyntheticDomChildren,
  containsImportedOmitWrappedCustomProps,
  containsAnyPickType,
} from './detect-dom-type-patterns.js';
import { resolvePropsType } from './resolve-react-props-type.js';
import {
  extractDefaultValues,
  extractSourceDefaultExpressions,
  extractSourceDefaultNodes,
  extractDestructuredBindingFallbackProps,
} from './extract-react-binding-defaults.js';
import { inferPrimitiveDomPropsFromImplementation, hasImplementationChildrenHint } from './collect-react-impl-hints.js';
import {
  collectElementPropNames,
  collectRenderPropSlots,
  declaresWrappedChildren,
  guessReactSlots,
} from './guess-react-slots.js';
import { extractPropTypes } from './extract-react-prop-types.js';
import { mergeSourceCandidates } from '../../../candidates/source-candidates.js';
import { collectReactSourceObservations } from './collect-react-source-observations.js';
import { recordSourceCandidateDiagnostics } from '../../../compiler/diagnostics.js';
import type { ExtractionDiagnostics } from '../../../candidates/types.js';
import { SOURCE_FACT_SCHEMA_VERSION } from '../../../candidates/types.js';
import { collectOmissionProofs } from './collect-omission-proofs.js';

export type RawComponentDefinitionInternal = RawComponentDefinition & {
  _componentIdentity?: string;
  _propsTypeName?: string;
  _propForwardingEdges?: PropForwardingEdge[];
  _funcNode?: FunctionLike;
  _storyOwners?: import('typescript').Node[];
};

export function extractReactComponentFromExport(
  name: string,
  declarations: Node[],
  sourceFile: SourceFile,
  isNext: boolean,
  usesCreateContext: boolean,
  diagnostics?: ExtractionDiagnostics,
  collectors?: ComponentFactCollectors,
  observationOptions?: ComponentSourceObservationOptions,
): RawComponentDefinitionInternal | null {
  const funcNode = resolveBestFunctionNode(declarations);
  if (!funcNode) return null;
  if (funcNode.getSourceFile().getFilePath() !== sourceFile.getFilePath()) return null;

  const framework = isNext ? ('next' as const) : ('react' as const);
  const source = sourceFile.getFilePath();
  const base = {
    name,
    source,
    sourcePath: source,
    framework,
    ...(usesCreateContext && { usesCreateContext: true }),
  };

  const params = funcNode.getParameters();
  const componentFacts = assembleComponentFacts(
    {
      name,
      sourcePath: source,
      framework,
      sourceText: sourceFile.getFullText(),
      sourceRange: {
        startLine: funcNode.getStartLineNumber(),
        endLine: funcNode.getEndLineNumber(),
        startOffset: funcNode.getStart(),
        endOffset: funcNode.getEnd(),
      },
      declaredTypeText: params[0]?.getTypeNode()?.getText() ?? null,
    },
    {
      sourceObservations: () =>
        collectComponentSourceObservations(funcNode, { ...observationOptions, componentBindings: declarations }),
      ...collectors,
    },
    { maxIterations: observationOptions?.closureMaxIterations, signal: observationOptions?.signal },
  );
  const evidence = componentFacts ? { componentFacts } : {};
  const storyOwners = [funcNode.compilerNode, ...declarations.map((declaration) => declaration.compilerNode)];
  if (params.length === 0) {
    return {
      ...base,
      ...evidence,
      props: [],
      slots: [],
      sourceCandidates: [],
      factSchemaVersion: SOURCE_FACT_SCHEMA_VERSION,
      _storyOwners: storyOwners,
    };
  }

  const resolvedPropsType = profileImportSync('compiler.react.resolve-props', () => resolvePropsType(params[0]), {
    component: name,
  });
  const firstParamType = resolvedPropsType.type;
  const firstParamTypeNode = resolvedPropsType.typeNode;
  const renderPropSlotNames = new Set<string>();
  const { props, hasChildren } = resolvedPropsType.suppressProps
    ? { props: [], hasChildren: false }
    : profileImportSync(
        'compiler.react.extract-props',
        () => extractPropsFromType(firstParamType, renderPropSlotNames, firstParamTypeNode),
        { component: name },
      );
  const hasExtractedProps = props.length > 0;
  const defaults = profileImportSync('compiler.react.defaults', () => extractDefaultValues(funcNode), {
    component: name,
  });
  const sourceDefaults = profileImportSync(
    'compiler.react.default-expressions',
    () => extractSourceDefaultExpressions(funcNode),
    { component: name },
  );
  const syntheticDomProps = resolvedPropsType.suppressProps
    ? []
    : getSyntheticDomAttributeProps(resolvedPropsType.typeNode);
  const allImplementationPrimitiveDomProps = resolvedPropsType.suppressProps
    ? []
    : inferPrimitiveDomPropsFromImplementation(funcNode, params[0]);
  const implementationPrimitiveDomProps =
    !hasExtractedProps && syntheticDomProps.length === 0 ? allImplementationPrimitiveDomProps : [];
  const sourceBindingFallbackProps = resolvedPropsType.suppressProps
    ? []
    : extractDestructuredBindingFallbackProps(funcNode, params[0], renderPropSlotNames);
  const shouldTryBindingFallback =
    !resolvedPropsType.suppressProps &&
    (containsImportedOmitWrappedCustomProps(firstParamTypeNode) ||
      containsAnyPickType(firstParamTypeNode) ||
      (!hasExtractedProps && Node.isObjectBindingPattern(params[0].getNameNode())));
  const bindingFallbackProps = shouldTryBindingFallback ? sourceBindingFallbackProps : [];

  const mergedPropsByName = new Map<string, RawPropDefinition>();
  for (const prop of props) mergedPropsByName.set(prop.name, prop);
  for (const prop of syntheticDomProps) if (!mergedPropsByName.has(prop.name)) mergedPropsByName.set(prop.name, prop);
  for (const prop of implementationPrimitiveDomProps)
    if (!mergedPropsByName.has(prop.name)) mergedPropsByName.set(prop.name, prop);
  for (const prop of bindingFallbackProps)
    if (!mergedPropsByName.has(prop.name)) mergedPropsByName.set(prop.name, prop);
  const resolvedProps = [...mergedPropsByName.values()];

  const noUsefulTypes = resolvedProps.length === 0 || resolvedProps.every((p) => p.type === 'any');
  const finalProps = noUsefulTypes ? (extractPropTypes(sourceFile, name) ?? resolvedProps) : resolvedProps;
  const propsWithDefaults = finalProps.map((p) =>
    defaults.has(p.name) ? { ...p, required: false, defaultValue: defaults.get(p.name)! } : p,
  );

  const propDataflow = profileImportSync(
    'compiler.react.dataflow',
    () => collectPropDataflow(funcNode, params[0], new Set(propsWithDefaults.map((p) => p.name))),
    { component: name },
  );
  const omissionProofs = resolvedPropsType.suppressProps
    ? undefined
    : profileImportSync(
        'compiler.react.omission-proofs',
        () =>
          collectOmissionProofs(
            funcNode.compilerNode,
            firstParamType.compilerType,
            funcNode.getProject().getTypeChecker().compilerObject,
          ),
        { component: name },
      );
  const { props: annotatedProps, slots } = guessReactSlots(
    propsWithDefaults.map((prop) => {
      const omissionProof = omissionProofs?.get(prop.name);
      return {
        ...prop,
        ...(propDataflow.intrinsicDomProps.has(prop.name) && { domAttribute: true }),
        ...(omissionProof && { omissionProof }),
      };
    }),
    hasChildren ||
      declaresWrappedChildren(params[0]) ||
      hasSyntheticDomChildren(resolvedPropsType.typeNode) ||
      hasImplementationChildrenHint(funcNode, params[0]),
    collectRenderPropSlots(firstParamType),
    collectElementPropNames(firstParamType),
  );

  const sourceCandidateResult = mergeSourceCandidates(
    profileImportSync(
      'compiler.react.candidates',
      () =>
        collectReactSourceObservations(firstParamType, props, source, funcNode, params[0], {
          suppressProps: resolvedPropsType.suppressProps,
          renderPropSlotNames,
          syntheticDomProps,
          sourceDefaults,
          sourceDefaultNodes: profileImportSync(
            'compiler.react.default-nodes',
            () => extractSourceDefaultNodes(funcNode),
            { component: name },
          ),
          runtimeProps: finalProps === resolvedProps ? [] : finalProps,
        }),
      { component: name },
    ),
    annotatedProps,
    slots,
  );

  recordSourceCandidateDiagnostics(diagnostics, source, name, sourceCandidateResult);

  const propsTypeName = firstParamTypeNode?.getText?.().trim();
  const propsTypeNameCapture = propsTypeName && /^[A-Za-z_$][\w$]*$/.test(propsTypeName) ? propsTypeName : undefined;

  return {
    ...base,
    ...evidence,
    props: annotatedProps,
    slots,
    sourceCandidates: sourceCandidateResult.candidates,
    factSchemaVersion: SOURCE_FACT_SCHEMA_VERSION,
    _componentIdentity: getComponentIdentity(funcNode),
    _funcNode: funcNode,
    _storyOwners: storyOwners,
    ...(propsTypeNameCapture ? { _propsTypeName: propsTypeNameCapture } : {}),
    ...(propDataflow.componentEdges.length > 0 ? { _propForwardingEdges: propDataflow.componentEdges } : {}),
  };
}
