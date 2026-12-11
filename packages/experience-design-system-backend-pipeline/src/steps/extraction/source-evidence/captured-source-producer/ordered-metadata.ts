export function dataProperty(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (!('value' in descriptor)) throw new TypeError('Captured source producer accessors are unsupported');
  return descriptor.value;
}

export function* orderedMetadata(value: object): Generator<{ key: string; value: unknown }> {
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const item = dataProperty(value, key);
    if (item !== undefined) yield { key, value: item };
  }
}

export function assertPlainContainer(value: object): void {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype && !(Array.isArray(value) && prototype === Array.prototype))
    throw new TypeError('Captured source producer requires plain records and arrays');
  if (typeof dataProperty(value, 'toJSON') === 'function')
    throw new TypeError('Captured source producer custom serialization is unsupported');
}
