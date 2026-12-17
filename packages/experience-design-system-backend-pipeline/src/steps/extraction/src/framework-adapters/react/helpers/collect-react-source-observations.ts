import type { Node, ParameterDeclaration, Type } from 'ts-morph';
import type { RawPropDefinition } from '../../../types/component.js';
import type { SourceCandidateObservation } from '../../../candidates/types.js';
import { observeRawProps, observeTypeProps } from '../../../candidates/source-candidates.js';
import { inferPrimitiveDomPropsFromImplementation } from './collect-react-impl-hints.js';
import { extractDestructuredBindingFallbackProps } from './extract-react-binding-defaults.js';
import { isExcludedPropName } from '../../../helpers/prop-exclusion.js';
import type { FunctionLike } from './resolve-component-function.js';
import { profileImportSync } from '../../../../../../profiling/import-profile.js';
import { profileImportWork } from '../../../../../../profiling/work-timing.js';

export function collectReactSourceObservations(
  type: Type,
  props: readonly RawPropDefinition[],
  sourcePath: string,
  funcNode: FunctionLike,
  parameter: ParameterDeclaration,
  options: {
    suppressProps: boolean;
    renderPropSlotNames: Set<string>;
    syntheticDomProps: readonly RawPropDefinition[];
    runtimeProps: readonly RawPropDefinition[];
    sourceDefaults: ReadonlyMap<string, string>;
    sourceDefaultNodes?: ReadonlyMap<string, Node>;
  },
): SourceCandidateObservation[] {
  const declared = profileImportSync('compiler.react.candidates.declared-props', () =>
    collectDeclaredProps(type, props),
  );
  return [
    ...profileImportWork('compiler.react.candidates.type-props', () =>
      observeTypeProps(type, [...declared.values()], sourcePath, {
        sourceDefaults: options.sourceDefaults,
        sourceDefaultNodes: options.sourceDefaultNodes,
        isExcludedName: isExcludedPropName,
      }),
    ),
    ...observeRawProps(options.syntheticDomProps, 'declaration', { origin: 'inherited-dom' }),
    ...profileImportSync('compiler.react.candidates.implementation-props', () =>
      observeRawProps(
        options.suppressProps ? [] : inferPrimitiveDomPropsFromImplementation(funcNode, parameter),
        'implementation',
      ),
    ),
    ...profileImportSync('compiler.react.candidates.binding-props', () =>
      observeRawProps(
        options.suppressProps
          ? []
          : extractDestructuredBindingFallbackProps(funcNode, parameter, options.renderPropSlotNames),
        'binding',
        { sourceDefaults: options.sourceDefaults, sourceDefaultNodes: options.sourceDefaultNodes },
      ),
    ),
    ...observeRawProps(options.runtimeProps, 'runtime-object', {
      sourceDefaults: options.sourceDefaults,
      sourceDefaultNodes: options.sourceDefaultNodes,
    }),
  ];
}

function collectDeclaredProps(type: Type, props: readonly RawPropDefinition[]): Map<string, RawPropDefinition> {
  const declared = new Map(props.map((prop) => [prop.name, prop]));
  for (const property of type.getProperties()) {
    if (declared.has(property.getName())) continue;
    const declaration = property.getValueDeclaration() ?? property.getDeclarations()[0];
    if (!declaration) continue;
    declared.set(property.getName(), {
      name: property.getName(),
      type: property.getTypeAtLocation(declaration).getText(declaration),
      required: !property.isOptional(),
    });
  }
  return declared;
}
