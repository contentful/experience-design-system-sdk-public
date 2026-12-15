import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';

export interface FailureCause {
  name: string;
  message: string;
  code?: string;
}
export interface FailureDiagnostic {
  id: string;
  phase: string;
  pid: number;
  threadId: number;
  causes: FailureCause[];
}
export interface FailureContext {
  phase: string;
  operation?: string;
  operationId?: string;
  stage?: string;
  attempt?: number;
  elapsedMs?: number;
  childPid?: number;
}

function data(value: unknown, key: string): unknown {
  try {
    if (!value || typeof value !== 'object') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}
function text(value: unknown, maximum: number): string {
  if (typeof value !== 'string') return '';
  let result = value
    .slice(0, maximum)
    .replace(
      /\b(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2<redacted>',
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer <redacted>');
  while (Buffer.byteLength(result) > maximum) result = result.slice(0, -1);
  return result;
}
export function errorCode(error: unknown): string | undefined {
  const value = data(error, 'code');
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : undefined;
}

export function captureFailureDiagnostic(
  error: unknown,
  context: FailureContext,
  directory?: string,
): FailureDiagnostic {
  let currentThreadId = 0;
  try {
    if (Number.isSafeInteger(threadId)) currentThreadId = threadId;
  } catch {}
  const errors: Array<FailureCause & { stack?: string }> = [];
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current instanceof Error && !seen.has(current); depth++) {
    seen.add(current);
    const code = errorCode(current);
    const name = text(data(current, 'name') ?? 'Error', 64);
    const message = text(data(current, 'message'), 384);
    let stack = '';
    try {
      stack = text(current.stack, 4096);
    } catch {}
    errors.push({
      name: /^[A-Za-z_$][A-Za-z0-9_$.-]{0,63}$/.test(name) ? name : 'Error',
      message,
      ...(code ? { code } : {}),
      ...(stack ? { stack } : {}),
    });
    current = data(current, 'cause');
  }
  if (!errors.length) errors.push({ name: 'Error', message: 'Non-error operation failure' });
  const phase = /^[A-Za-z][A-Za-z0-9.-]{0,63}$/.test(context.phase) ? context.phase : 'operation';
  const diagnostic: FailureDiagnostic = {
    id: randomUUID(),
    phase,
    pid: process.pid,
    threadId: currentThreadId,
    causes: errors.map(({ stack: _stack, ...cause }) => cause),
  };
  const metadata: Record<string, string | number> = {};
  for (const key of ['operation', 'operationId', 'stage'] as const) {
    const value = context[key];
    if (typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value)) metadata[key] = value;
  }
  for (const key of ['attempt', 'elapsedMs', 'childPid'] as const) {
    const value = context[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) metadata[key] = value;
  }
  const record =
    JSON.stringify({
      type: 'import-failure',
      schemaVersion: 1,
      timestampMs: Date.now(),
      diagnostic,
      context: metadata,
      errors,
    }) + '\n';
  try {
    if (directory) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      appendFileSync(join(directory, `failures.${process.pid}.${diagnostic.threadId}.jsonl`), record, { mode: 0o600 });
    } else process.stderr.write(record);
  } catch {}
  return diagnostic;
}

export function validFailureDiagnostic(value: unknown): value is FailureDiagnostic {
  if (!value || typeof value !== 'object') return false;
  const entry = value as FailureDiagnostic;
  if (
    Object.keys(entry).some((key) => !['id', 'phase', 'pid', 'threadId', 'causes'].includes(key)) ||
    typeof entry.id !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(entry.id) ||
    typeof entry.phase !== 'string' ||
    !/^[A-Za-z][A-Za-z0-9.-]{0,63}$/.test(entry.phase) ||
    !Number.isSafeInteger(entry.pid) ||
    entry.pid < 1 ||
    !Number.isSafeInteger(entry.threadId) ||
    entry.threadId < 0 ||
    !Array.isArray(entry.causes) ||
    !entry.causes.length ||
    entry.causes.length > 3
  )
    return false;
  return entry.causes.every(
    (cause) =>
      cause &&
      typeof cause === 'object' &&
      Object.keys(cause).every((key) => ['name', 'message', 'code'].includes(key)) &&
      typeof cause.name === 'string' &&
      /^[A-Za-z_$][A-Za-z0-9_$.-]{0,63}$/.test(cause.name) &&
      typeof cause.message === 'string' &&
      Buffer.byteLength(cause.message) <= 384 &&
      (cause.code === undefined || (typeof cause.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(cause.code))),
  );
}
