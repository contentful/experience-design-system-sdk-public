import type { DatabaseSync } from 'node:sqlite';
import { openCapturedSource } from './source-evidence-store/reader.js';

type ReadOptions = { storageDirectory?: string; signal?: AbortSignal };

const ABSENT_SOURCE_REASONS = new Set(['completed-extraction-step-unavailable', 'saved-source-envelope-unavailable']);

const TRANSIENT_SQLITE_CODES = new Set([5, 6, 7, 10, 13]);
const TRANSIENT_SYSTEM_CODES = new Set([
  'EMFILE',
  'ENFILE',
  'EBUSY',
  'EAGAIN',
  'ENOMEM',
  'ENOSPC',
  'EIO',
  'EACCES',
  'EPERM',
]);

function isTransientOrBug(error: unknown): boolean {
  if (error instanceof TypeError || error instanceof ReferenceError) return true;
  if (typeof error !== 'object' || error === null) return false;
  const { errcode, code } = error as { errcode?: unknown; code?: unknown };
  return (
    (typeof errcode === 'number' && TRANSIENT_SQLITE_CODES.has(errcode & 0xff)) ||
    (typeof code === 'string' && TRANSIENT_SYSTEM_CODES.has(code))
  );
}

export class SourceStoreUnavailableError extends Error {
  override readonly name = 'SourceStoreUnavailableError';
  constructor(
    readonly sessionId: string,
    readonly reason: string,
  ) {
    super(`Saved source evidence for session ${sessionId} can't be read (${reason}). Run extraction again.`);
  }
}

export function assertCapturedSourceReadable(db: DatabaseSync, sessionId: string, options: ReadOptions = {}): void {
  options.signal?.throwIfAborted();
  const opened = openCapturedSource(db, sessionId, undefined, options);
  if (opened.readiness !== 'ready') {
    if (ABSENT_SOURCE_REASONS.has(opened.reason)) return;
    if (isTransientOrBug(opened.error)) throw opened.error;
    throw new SourceStoreUnavailableError(sessionId, opened.reason);
  }
  try {
    options.signal?.throwIfAborted();
    opened.authority.assertCurrent();
  } finally {
    opened.authority.close();
  }
}
