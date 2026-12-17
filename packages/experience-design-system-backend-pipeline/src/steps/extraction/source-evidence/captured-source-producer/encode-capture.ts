import type { CapturedSourceWriter } from '../../../../persistence/src/session/repositories/source-evidence-store/writer.js';
import { SOURCE_UNIT_BYTES } from '../../../../persistence/src/session/repositories/source-evidence-store/types.js';
import type { EvidenceValue } from '../../../../source-evidence/indexed-evidence/types.js';
import { captureJsonFragments } from '../json-fragments.js';
import { assertPlainContainer, dataProperty, orderedMetadata } from './ordered-metadata.js';
import { countImportWork, measureImportWork } from '../../../../profiling/work-timing.js';
import type { CapturedSourceProducerInput } from './types.js';

export const CAPTURED_TEXT_CHUNK_UNITS = 4096;
const MAX_DEPTH = 128;

function assertSupported(value: unknown, active: Set<object>, signal?: AbortSignal, depth = 1): void {
  signal?.throwIfAborted();
  if (depth > MAX_DEPTH) throw new RangeError('Captured source producer exceeds supported nesting depth');
  if (value === null || ['string', 'number', 'boolean', 'undefined'].includes(typeof value)) return;
  if (typeof value !== 'object') throw new TypeError('Captured source producer contains an unsupported value');
  assertPlainContainer(value);
  if (active.has(value)) throw new TypeError('Captured source producer contains a cycle');
  active.add(value);
  try {
    if (Array.isArray(value))
      for (let index = 0; index < value.length; index++)
        assertSupported(dataProperty(value, String(index)), active, signal, depth + 1);
    else for (const entry of orderedMetadata(value)) assertSupported(entry.value, active, signal, depth + 1);
  } finally {
    active.delete(value);
  }
}

function admitUnit(value: unknown, name: string, signal?: AbortSignal): void {
  let bytes = 0;
  for (const fragment of captureJsonFragments(value)) {
    signal?.throwIfAborted();
    bytes += Buffer.byteLength(fragment);
    if (bytes > SOURCE_UNIT_BYTES)
      throw new RangeError(`Captured source producer ${name} exceeds the compatibility unit budget`);
  }
}

function preflight(input: CapturedSourceProducerInput): void {
  for (const value of [input.capture, input.observations, input.candidateDigests])
    assertSupported(value, new Set(), input.signal);
  if (input.capture.inventory !== undefined) admitUnit(input.capture.inventory, 'inventory', input.signal);
  for (const index of input.observations.referenceIndexes ?? []) admitUnit(index, 'reference index', input.signal);
  for (const file of input.capture.files)
    for (const ref of file.componentRefs) admitUnit(ref, 'component reference', input.signal);
}

function* textChunks(value: string, signal?: AbortSignal): Generator<string> {
  for (let start = 0; start < value.length; start += CAPTURED_TEXT_CHUNK_UNITS) {
    signal?.throwIfAborted();
    yield value.slice(start, start + CAPTURED_TEXT_CHUNK_UNITS);
  }
}

export function encodeCaptureValue(
  writer: CapturedSourceWriter,
  value: unknown,
  signal?: AbortSignal,
  forceText = false,
): EvidenceValue {
  signal?.throwIfAborted();
  countImportWork('encodedValues');
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string')
    return forceText || value.length > CAPTURED_TEXT_CHUNK_UNITS
      ? measureImportWork('utf8EncodeMs', () => writer.text(textChunks(value, signal)))
      : measureImportWork('jsonEncodeMs', () => writer.encode(value));
  if (typeof value !== 'object') throw new TypeError('Captured source producer contains an unsupported value');
  if (Array.isArray(value)) {
    const array = value;
    function* entries() {
      for (let index = 0; index < array.length; index++)
        yield encodeCaptureValue(writer, dataProperty(array, String(index)), signal);
    }
    countImportWork('encodedArrays');
    return measureImportWork('insertMs', () => writer.array(entries()));
  }
  const object = value;
  countImportWork('encodedObjects');
  function* entries() {
    for (const entry of measureImportWork('sortMs', () => orderedMetadata(object)))
      yield { key: entry.key, value: encodeCaptureValue(writer, entry.value, signal, entry.key === 'text') };
  }
  return measureImportWork('insertMs', () => writer.object(entries()));
}

export function encodeCapturedSource(writer: CapturedSourceWriter, input: CapturedSourceProducerInput) {
  try {
    preflight(input);
    return writer.finalize({
      capture: encodeCaptureValue(writer, input.capture, input.signal),
      observations: encodeCaptureValue(writer, input.observations, input.signal),
      ...(input.candidateDigests !== undefined
        ? { candidateDigests: encodeCaptureValue(writer, input.candidateDigests, input.signal) }
        : {}),
      extractionByteBinding: input.capture.extractionByteBinding,
      expectedLogicalDigest: input.expectedLogicalDigest,
    });
  } catch (error) {
    try {
      writer.abort();
    } catch {
      /* Published immutable artifacts cannot be aborted. */
    }
    throw error;
  }
}
