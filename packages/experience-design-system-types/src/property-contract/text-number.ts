import { cloneJson, own, type JsonValue } from './json-value.js';
import { matchingDiscriminatedUnionMember } from './discriminated-union.js';
import type { TargetDefinition } from './target-definition.js';

export function textNumberUnion(
  node: { kind: string; alternatives?: readonly string[] },
  nodes: ReadonlyMap<string, { kind: string }>,
): boolean {
  if (node.kind !== 'union') return false;
  const kinds = new Set(
    (node.alternatives ?? [])
      .map((id) => nodes.get(id)?.kind)
      .filter((kind) => !['null', 'undefined', 'never'].includes(kind ?? '')),
  );
  return kinds.size === 2 && kinds.has('string') && kinds.has('number');
}

export function textDefault(target: TargetDefinition, value: JsonValue): JsonValue {
  if (target.type === 'String' && typeof value === 'number') return String(value);
  if (target.type === 'Array' && target.items && Array.isArray(value))
    return value.map((item) => textDefault(target.items!, item));
  if (target.type === 'Record' && target.fields && value && typeof value === 'object' && !Array.isArray(value)) {
    const result = cloneJson(value);
    for (const [key, field] of Object.entries(target.fields))
      if (own(result, key))
        Object.defineProperty(result, key, {
          value: textDefault(field, result[key]!),
          enumerable: true,
          writable: true,
          configurable: true,
        });
    return result;
  }
  if (target.type === 'DiscriminatedUnion' && value && typeof value === 'object' && !Array.isArray(value)) {
    const member = matchingDiscriminatedUnionMember(target as unknown as Record<string, unknown>, value, 'target');
    if (member) return textDefault(member as unknown as TargetDefinition, value);
  }
  return value;
}
