import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  captureFailureDiagnostic,
  errorCode,
  validFailureDiagnostic,
} from '../../src/profiling/failure-diagnostics.js';

let directory: string;
const records = () =>
  readdirSync(directory).flatMap((name) =>
    readFileSync(join(directory, name), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  );

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'failure-diagnostics-'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe('captureFailureDiagnostic', () => {
  it('records the cause chain with redacted secrets and returns a valid diagnostic', () => {
    const cause = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const error = new Error('write failed with token=abc123 and Bearer xyz.789', { cause });

    const diagnostic = captureFailureDiagnostic(
      error,
      { phase: 'source.write', stage: 'capture', attempt: 2 },
      directory,
    );

    expect(validFailureDiagnostic(diagnostic)).toBe(true);
    expect(diagnostic.phase).toBe('source.write');
    expect(diagnostic.causes).toEqual([
      { name: 'Error', message: 'write failed with token=<redacted> and Bearer <redacted>' },
      { name: 'Error', message: 'disk full', code: 'ENOSPC' },
    ]);
    const [record] = records();
    expect(record).toMatchObject({
      type: 'import-failure',
      schemaVersion: 1,
      diagnostic,
      context: { stage: 'capture', attempt: 2 },
    });
    expect(record.errors[0].stack).toContain('write failed');
  });

  it('falls back to safe values for non-errors, unsafe phases and invalid context', () => {
    const diagnostic = captureFailureDiagnostic(
      'boom',
      { phase: '../etc', stage: 'has spaces', attempt: -1 },
      directory,
    );

    expect(diagnostic.phase).toBe('operation');
    expect(diagnostic.causes).toEqual([{ name: 'Error', message: 'Non-error operation failure' }]);
    expect(records()[0].context).toEqual({});
  });
});

describe('validFailureDiagnostic', () => {
  it('rejects extra fields, malformed ids and unsafe causes', () => {
    const valid = captureFailureDiagnostic(new Error('x'), { phase: 'run' }, directory);

    expect(validFailureDiagnostic({ ...valid, extra: true })).toBe(false);
    expect(validFailureDiagnostic({ ...valid, id: 'not-a-uuid' })).toBe(false);
    expect(validFailureDiagnostic({ ...valid, causes: [] })).toBe(false);
    expect(validFailureDiagnostic({ ...valid, causes: [{ name: 'Error', message: 'x', stack: 'y' }] })).toBe(false);
    expect(validFailureDiagnostic(null)).toBe(false);
  });
});

describe('errorCode', () => {
  it('accepts only upper-case symbolic codes', () => {
    expect(errorCode(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe('EACCES');
    expect(errorCode(Object.assign(new Error('x'), { code: 'lower' }))).toBeUndefined();
    expect(errorCode({ code: 42 })).toBeUndefined();
  });
});
