import type { CDFComponentEntry, CDFPropertyDefinition } from '../cdf/types.js';
import type { LogicalSourceNode } from './logical-source-graph.js';
import { cloneJson, jsonEqual, own, type JsonValue } from './json-value.js';
import type { LogicalPhysicalMapping } from './representation-plan.js';

const FIXED_REASON = 'Required input with exactly one compiler-declared value; the host reconstructs it';

function singleValue(property: CDFPropertyDefinition): JsonValue | undefined {
  if (property.$type === 'Literal' && own(property, 'value')) return property.value as JsonValue;
  return property.$values?.length === 1 ? (property.$values[0] as JsonValue) : undefined;
}

function provesSingleValue(node: LogicalSourceNode | undefined, value: JsonValue): boolean {
  return (
    !!node &&
    node.required &&
    node.nullable === false &&
    node.undefinable === false &&
    node.domain.provenance === 'compiler' &&
    node.domain.openness === 'closed' &&
    node.domain.declaredValues.length === 1 &&
    jsonEqual(node.domain.declaredValues[0], value)
  );
}

export function hideFixedModelFields(
  model: { key: string; entry: CDFComponentEntry },
  nodes: ReadonlyMap<string, LogicalSourceNode>,
  mappings: ReadonlyMap<string, LogicalPhysicalMapping>,
): boolean {
  let hidden = false;
  for (const [name, property] of Object.entries(model.entry.$properties)) {
    const value = singleValue(property);
    if (!property.$required || value === undefined) continue;
    const mapped = [...mappings.values()].filter((item) => item.componentKey === model.key && item.field === name);
    const root = mapped.find((item) => item.withinValue?.path.length === 0);
    if (!provesSingleValue(root && nodes.get(root.nodeId), value)) continue;
    for (const item of mapped) {
      item.disposition = 'reconstruction';
      item.reconstruction = { kind: 'fixed-value', value: cloneJson(value) };
      item.reason = FIXED_REASON;
    }
    delete model.entry.$properties[name];
    hidden = true;
  }
  return hidden;
}
