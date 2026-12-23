import {
  buildCDF,
  CDF_SCHEMA_URL,
  DESIGN_TOKEN_TYPES,
  validateCDF,
  type CDFComponentEntry,
  type CDFValidationError,
} from '@contentful/experience-design-system-types';
import type { ToolCall } from '../../../agents/types/tool-calls.js';
import { modelSlotNames } from '../../../persistence/src/session/repositories/model-selections.js';
import type { RawComponentDefinition } from '../../../steps/extraction/src/types/component.js';

export class GenerationPreflightError extends Error {
  constructor(readonly errors: string[]) {
    super(`Generation preflight failed:\n${errors.join('\n')}`);
    this.name = 'GenerationPreflightError';
  }
}

export function validateGenerationCalls(
  component: Pick<RawComponentDefinition, 'props' | 'slots'>,
  calls: ToolCall[],
  allowedComponentNames: Pick<ReadonlySet<string>, 'has'>,
  invalidCalls: string[],
  models: ReadonlyMap<string, { candidateId: string }> = new Map(),
): void {
  const errors = [...invalidCalls];
  const props = new Set(component.props.map((prop) => prop.name));
  const slots = new Set(component.slots.map((slot) => slot.name));
  const tokenKinds = new Set<string>(DESIGN_TOKEN_TYPES);
  for (const call of calls) {
    if (call.tool === 'classify_prop') {
      const model = models.get(call.prop);
      if (call.representation_selection) {
        if (!model)
          errors.push(`Property "${call.prop}": it has no named model to select; classify it with a cdf_type instead.`);
        else if (call.cdf_category !== 'content')
          errors.push(`Property "${call.prop}": a model selection is a content slot; use cdf_category "content".`);
        else if (call.representation_selection.candidateId !== model.candidateId)
          errors.push(
            `Property "${call.prop}": candidateId must be "${model.candidateId}", the candidateId \`model\` returns.`,
          );
      } else if (model) {
        errors.push(
          `Property "${call.prop}": it has a named model; select it with representation_selection instead of a cdf_type.`,
        );
      } else if (!call.cdf_type) {
        errors.push(`Property "${call.prop}": classification requires a cdf_type.`);
      }
      if (call.cdf_type === 'enum' && !call.values?.length) {
        errors.push(`Property "${call.prop}": enum classification requires a non-empty values list.`);
      }
      if (call.cdf_type === 'token' && call.token_kind && !tokenKinds.has(call.token_kind)) {
        errors.push(`Property "${call.prop}": unknown token kind "${call.token_kind}".`);
      }
      if (call.cdf_type === 'media' || call.cdf_type === 'link') {
        errors.push(
          `Property "${call.prop}": cdf_type "${call.cdf_type}" has no target property type. Use "string" for a URL or asset reference, or "record" with fields for an object such as { url, alt }.`,
        );
      }
      if ((call.cdf_type === 'record' || call.cdf_type === 'array') && call.cdf_category !== 'content') {
        errors.push(
          `Property "${call.prop}": cdf_type "${call.cdf_type}" is only a content property; classify it in the content category.`,
        );
      }
      if (call.cdf_type === 'richtext' && call.cdf_category !== 'content') {
        errors.push(
          `Property "${call.prop}": cdf_type "richtext" is only a content property; use "string" in the ${call.cdf_category} category.`,
        );
      }
    }
    if ((call.tool === 'classify_prop' || call.tool === 'exclude_prop') && !props.has(call.prop)) {
      errors.push(`Property "${call.prop}" does not exist in the extracted component.`);
    } else if (call.tool === 'classify_slot') {
      if (!slots.has(call.slot)) errors.push(`Slot "${call.slot}" does not exist in the extracted component.`);
      for (const name of call.allowed_components ?? []) {
        if (!allowedComponentNames.has(name)) {
          errors.push(`Slot "${call.slot}" refers to unknown component "${name}".`);
        }
      }
    }
  }
  if (errors.length > 0) throw new GenerationPreflightError(errors);
}

export function validateGeneratedCDF(component: { key: string; entry: CDFComponentEntry }): void {
  const modelSlots = modelSlotNames(component.entry);
  const isolated = {
    key: component.key,
    entry: {
      ...component.entry,
      ...(component.entry.$slots
        ? {
            $slots: Object.fromEntries(
              Object.entries(component.entry.$slots).map(([name, { $allowedComponents: references, ...slot }]) => [
                name,
                modelSlots.has(name) && references ? { ...slot, $allowedComponents: references } : slot,
              ]),
            ),
          }
        : {}),
    },
  };
  let document: ReturnType<typeof buildCDF>;
  try {
    document = buildCDF([isolated], []);
  } catch (error) {
    const fields = validateCDF({ $schema: CDF_SCHEMA_URL, [isolated.key]: isolated.entry });
    throw new GenerationPreflightError(
      fields.valid ? [error instanceof Error ? error.message : String(error)] : formatValidationErrors(fields.errors),
    );
  }
  const validation = validateCDF(document);
  if (!validation.valid) throw new GenerationPreflightError(formatValidationErrors(validation.errors));
}

function formatValidationErrors(errors: CDFValidationError[]): string[] {
  return [
    ...new Set(errors.map((error) => `${error.path}: ${error.message}${error.expected ? ` (${error.expected})` : ''}`)),
  ];
}
