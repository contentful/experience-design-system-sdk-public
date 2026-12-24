import type { RawPropDefinition } from '../../../steps/extraction/src/types/component.js';
import {
  classificationDefaultIntent,
  type CDFComponentEntry,
  type ClassifiedPropertyCall,
} from '@contentful/experience-design-system-types';
import { readToolCallObjects } from '../../../agents/parsers/helpers/read-tool-call-objects.js';
import { isEmptySourceDefault } from '../../../persistence/src/session/repositories/db.js';

const DECISION_FIELDS = {
  cdf_type: '$type',
  cdf_category: '$category',
  token_kind: '$token.kind',
  required: '$required',
  description: '$description',
};

function keptFields(
  base: Record<string, unknown> | undefined,
  extracted: RawPropDefinition | undefined,
  cdfType: unknown,
): Record<string, unknown> {
  const source = extracted?.defaultValue;
  return {
    $values: extracted?.allowedValues?.length ? extracted.allowedValues : undefined,
    $default:
      cdfType === 'token'
        ? base?.$default
        : source === undefined || isEmptySourceDefault(source)
          ? undefined
          : cdfType === 'boolean'
            ? source === 'true'
            : source,
  };
}

/** Preserve the final proposal's invalid fields for review rather than parsing them away. */
export function buildGenerationReviewDraft(
  stdout: string,
  base: CDFComponentEntry,
  extractedProps: readonly RawPropDefinition[],
): CDFComponentEntry {
  const entry: Record<string, unknown> = { ...base };
  const baseProperties = base.$properties as unknown as Record<string, Record<string, unknown>>;
  const properties = new Map(Object.entries(baseProperties));
  const slots = new Map<string, Record<string, unknown>>(Object.entries(base.$slots ?? {}));
  for (const call of readToolCallObjects(stdout).objects) {
    if (call.tool === 'classify_component' && Object.hasOwn(call, 'description')) entry.$description = call.description;
    if (call.tool === 'classify_prop' && typeof call.prop === 'string' && call.prop) {
      if (call.representation_selection && base.$representationPlans?.[call.prop]) continue;
      const property: Record<string, unknown> = {};
      for (const [source, target] of Object.entries(DECISION_FIELDS)) {
        if (Object.hasOwn(call, source)) property[target] = call[source];
      }
      const kept = call.representation_selection
        ? {}
        : keptFields(
            baseProperties[call.prop],
            extractedProps.find((prop) => prop.name === call.prop),
            call.cdf_type,
          );
      const values = Object.hasOwn(call, 'values') ? call.values : call.cdf_type === 'token' ? undefined : kept.$values;
      if (values !== null && values !== undefined) property.$values = values;
      const intent = classificationDefaultIntent(call as Pick<ClassifiedPropertyCall, 'default' | 'default_intent'>);
      const value = intent.action === 'set' ? intent.value : intent.action === 'clear' ? undefined : kept.$default;
      if (value !== undefined) property.$default = value;
      properties.set(call.prop, property);
    } else if (call.tool === 'exclude_prop' && typeof call.prop === 'string' && call.prop) {
      const extracted = extractedProps.find((prop) => prop.name === call.prop);
      properties.set(call.prop, {
        $type: extracted?.type === 'boolean' ? 'boolean' : 'string',
        $category: 'unattached',
        ...(extracted?.description ? { $description: extracted.description } : {}),
      });
    } else if (call.tool === 'classify_slot' && typeof call.slot === 'string' && call.slot) {
      const slot: Record<string, unknown> = {};
      for (const [source, target] of Object.entries({
        required: '$required',
        description: '$description',
        allowed_components: '$allowedComponents',
      })) {
        if (Object.hasOwn(call, source)) slot[target] = call[source];
      }
      slots.set(call.slot, slot);
    }
  }
  entry.$properties = Object.fromEntries(properties);
  if (slots.size > 0) entry.$slots = Object.fromEntries(slots);
  // This is editable CDF-shaped data, intentionally not a schema-valid document.
  return entry as unknown as CDFComponentEntry;
}
