import type { RawPropDefinition } from '../../../steps/extraction/src/types/component.js';
import type { CDFComponentEntry } from '@contentful/experience-design-system-types';
import { readToolCallObjects } from '../../../agents/parsers/helpers/read-tool-call-objects.js';
import { isEmptySourceDefault } from '../../../persistence/src/session/repositories/db.js';

const DECISION_FIELDS = {
  cdf_type: '$type',
  cdf_category: '$category',
  token_kind: '$token.kind',
  required: '$required',
  description: '$description',
};

const CLEARABLE_FIELDS = { values: '$values', default: '$default' } as const;

function keptFields(
  base: Record<string, unknown> | undefined,
  extracted: RawPropDefinition | undefined,
  cdfType: unknown,
): Record<string, unknown> {
  if (base) return { $values: base.$values, $default: base.$default };
  const source = extracted?.defaultValue;
  return {
    $values: extracted?.allowedValues?.length ? extracted.allowedValues : undefined,
    $default:
      source === undefined || isEmptySourceDefault(source)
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
      const property: Record<string, unknown> = {};
      for (const [source, target] of Object.entries(DECISION_FIELDS)) {
        if (Object.hasOwn(call, source)) property[target] = call[source];
      }
      const kept = keptFields(
        baseProperties[call.prop],
        extractedProps.find((prop) => prop.name === call.prop),
        call.cdf_type,
      );
      for (const [source, target] of Object.entries(CLEARABLE_FIELDS)) {
        if (target === '$values' && call.cdf_type === 'token' && !Object.hasOwn(call, source)) continue;
        const value = Object.hasOwn(call, source) ? call[source] : kept[target];
        if (value !== null && value !== undefined) property[target] = value;
      }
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
