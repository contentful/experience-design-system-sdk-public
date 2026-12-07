import { createHash } from 'node:crypto';

const DEFAULT_FRAGMENT_BYTES = 32 * 1024;
type Frame =
  | { kind: 'value'; value: unknown }
  | { kind: 'object'; value: Record<string, unknown>; keys: string[]; index: number; emitted: boolean }
  | { kind: 'array'; value: unknown[]; index: number };

function* stringFragments(value: string, fragmentBytes: number): Generator<string> {
  yield '"';
  const scalarUnits = Math.floor((fragmentBytes - 2) / 6);
  for (let start = 0; start < value.length; ) {
    let end = Math.min(value.length, start + scalarUnits);
    const last = value.charCodeAt(end - 1);
    const next = value.charCodeAt(end);
    if (end < value.length && last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
    yield JSON.stringify(value.slice(start, end)).slice(1, -1);
    start = end;
  }
  yield '"';
}

function propertyValue(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (!('value' in descriptor)) throw new TypeError('Capture JSON accessors are unsupported');
  return descriptor.value;
}

export function* captureJsonFragments(value: unknown, fragmentBytes = DEFAULT_FRAGMENT_BYTES): Generator<string> {
  if (!Number.isSafeInteger(fragmentBytes) || fragmentBytes < 64 || fragmentBytes > 65_536)
    throw new RangeError('Invalid capture JSON fragment size');
  const active = new Set<object>();
  const stack: Frame[] = [{ kind: 'value', value }];
  while (stack.length) {
    const frame = stack.pop()!;
    if (frame.kind === 'object') {
      let next: { key: string; value: unknown } | undefined;
      while (frame.index < frame.keys.length) {
        const key = frame.keys[frame.index++]!;
        const item = propertyValue(frame.value, key);
        if (item !== undefined) {
          next = { key, value: item };
          break;
        }
      }
      if (!next) {
        active.delete(frame.value);
        yield '}';
        continue;
      }
      if (frame.emitted) yield ',';
      frame.emitted = true;
      yield* stringFragments(next.key, fragmentBytes);
      yield ':';
      stack.push(frame, { kind: 'value', value: next.value });
      continue;
    }
    if (frame.kind === 'array') {
      if (frame.index === frame.value.length) {
        active.delete(frame.value);
        yield ']';
        continue;
      }
      if (frame.index) yield ',';
      const item = propertyValue(frame.value, String(frame.index++));
      stack.push(frame, { kind: 'value', value: item === undefined ? null : item });
      continue;
    }
    const item = frame.value;
    if (item === null) yield 'null';
    else if (typeof item === 'string') yield* stringFragments(item, fragmentBytes);
    else if (typeof item === 'boolean') yield item ? 'true' : 'false';
    else if (typeof item === 'number') yield JSON.stringify(item);
    else if (typeof item === 'object') {
      if (active.has(item)) throw new TypeError('Capture JSON contains a cycle');
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null && !Array.isArray(item))
        throw new TypeError('Capture JSON requires plain records');
      if (typeof propertyValue(item, 'toJSON') === 'function')
        throw new TypeError('Capture JSON custom serialization is unsupported');
      active.add(item);
      if (Array.isArray(item)) {
        yield '[';
        stack.push({ kind: 'array', value: item, index: 0 });
      } else {
        yield '{';
        stack.push({
          kind: 'object',
          value: item as Record<string, unknown>,
          keys: Object.keys(item),
          index: 0,
          emitted: false,
        });
      }
    } else throw new TypeError('Capture JSON contains an unsupported value');
  }
}

export function hashCaptureJson(value: unknown, fragmentBytes = DEFAULT_FRAGMENT_BYTES): string {
  const hash = createHash('sha256');
  for (const fragment of captureJsonFragments(value, fragmentBytes)) hash.update(fragment, 'utf8');
  return hash.digest('hex');
}
