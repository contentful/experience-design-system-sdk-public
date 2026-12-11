import { SourceIsolationError } from '../../src/source-analysis/isolation/errors.js';
import { expect, it } from 'vitest';
import { ImportMemoryCapacityError } from '../../src/memory/evidence-memory-errors.js';
import {
  encodeSourceOperationError,
  decodeSourceOperationError,
} from '../../src/source-analysis/isolation/operation-error.js';

it('preserves actionable ordinary source error name/message and bounded native codes', () => {
  const error = Object.assign(new Error('Completed source snapshot is unavailable for this session.'), {
    name: 'SourceError',
    code: 'SOURCE_UNAVAILABLE',
    cause: new Error('private payload'),
    stack: 'private stack',
  });
  const encoded = encodeSourceOperationError(error, 'loadSession');
  expect(encoded).not.toHaveProperty('cause');
  expect(encoded).not.toHaveProperty('stack');
  expect(decodeSourceOperationError(encoded, 'loadSession')).toMatchObject({
    name: error.name,
    message: error.message,
    code: 'SOURCE_UNAVAILABLE',
  });
});

it('reconstructs the real memory refusal class with exact structured metadata', () => {
  const error = new ImportMemoryCapacityError(
    'measurement-limit',
    4096,
    100,
    'Evidence measurement cannot inspect accessors.',
  );
  const decoded = decodeSourceOperationError(encodeSourceOperationError(error, 'indexExploration'), 'indexExploration');
  expect(decoded).toBeInstanceOf(ImportMemoryCapacityError);
  expect(decoded).toMatchObject({
    code: 'IMPORT_MEMORY_CAPACITY',
    reason: error.reason,
    budgetBytes: 4096,
    observedRssBytes: 100,
    message: error.message,
  });
});

it('refuses foreign, unmarked, malformed and oversized error transport', () => {
  const encoded = encodeSourceOperationError(new Error('Missing evidence'), 'loadSession');
  expect(decodeSourceOperationError(encoded, 'capture')).toBeUndefined();
  expect(decodeSourceOperationError({ name: 'Error', message: 'private provider payload' }, 'capture')).toBeUndefined();
  expect(decodeSourceOperationError({ ...encoded, message: 'x'.repeat(1000000) }, 'loadSession')).toBeUndefined();
  expect(
    decodeSourceOperationError(
      {
        ...encoded,
        code: 'IMPORT_MEMORY_CAPACITY',
        capacity: { reason: 'measurement-limit', budgetBytes: -1, observedRssBytes: 0 },
      },
      'loadSession',
    ),
  ).toBeUndefined();
  expect(() => encodeSourceOperationError(new Error('x'.repeat(1000000)), 'capture')).toThrowError(
    expect.objectContaining({
      code: 'SOURCE_ISOLATION_FAILURE',
      failure: expect.objectContaining({ reason: 'result-too-large' }),
    }),
  );
});

it('names the failed isolation boundary and reason without discarding structured diagnostics', () => {
  const failure = {
    reason: 'result-too-large' as const,
    operation: 'indexExploration',
    scope: 'result' as const,
    limitBytes: 1024,
  };
  const error = new SourceIsolationError(failure);
  expect(error.message).toContain('indexExploration: result-too-large at result');
  expect(error.failure).toBe(failure);
});
