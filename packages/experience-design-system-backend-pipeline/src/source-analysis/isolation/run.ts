import {
  isGenerationMemoryObservation,
  isExtractionSourceOperation,
  withBoundedEvidenceMemory,
} from '../../memory/generation-memory-mode.js';
import { importProfileDirectory } from '../../profiling/import-profile.js';
import { boundPreparationProgress, type PreparationStepProgress } from '../../profiling/preparation-progress.js';
import {
  assertCompactExtractionInput,
  compactExtractionResultLimits,
} from '../../orchestrators/run-extract-and-compose-session/compact-types.js';
import type { SourceAnalysisTasks } from '../types.js';
import type { ExtractionEndpointProgress } from '../../steps/extraction/src/types/contract.js';
import { defaultTransportLimits, type TransportLimits } from './transport.js';
import {
  admitParentAllocation,
  measureTransportValue,
  readTransportValue,
  validateTransportLimits,
  writeTransportValue,
} from './transport.js';
import { SourceIsolationError } from './errors.js';
import {
  boundedImportProgress,
  validSessionNotification,
  type IsolationReply,
  type IsolationStart,
} from './protocol.js';
import { prepareCompileCacheDirectory } from '../../persistence/src/session/helpers/config-root.js';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAbortError, throwIfAborted } from '../../helpers/abort.js';
import { decodeSourceOperationError } from './operation-error.js';

export interface IsolatedSourceOptions {
  workerEntry: URL;
  signal?: AbortSignal;
  writesSession?: boolean;
  onActivity?: (activity: string) => void;
  onPreparation?: (steps: readonly PreparationStepProgress[]) => void;
  onProgress?: (progress: ExtractionEndpointProgress) => void;
  onMemory?: (observation: { pid: number; rssBytes: number }) => void;
  transportLimits?: TransportLimits;
  resultTransportLimits?: TransportLimits;
  onImportProgress?: (
    progress: import('../../orchestrators/run-extract-and-compose-session/types.js').ExtractAndComposeProgress,
  ) => void;
  onSessionCreated?: (sessionId: string) => void | Promise<void>;
  childHeapMb?: number;
  childRssLimitBytes?: number;
}

export async function runIsolatedSourceAnalysis<K extends keyof SourceAnalysisTasks>(
  kind: K,
  input: SourceAnalysisTasks[K]['input'],
  options: IsolatedSourceOptions,
): Promise<SourceAnalysisTasks[K]['output']> {
  if (isGenerationMemoryObservation() && isExtractionSourceOperation(kind))
    return withBoundedEvidenceMemory(() => runIsolatedSourceAnalysis(kind, input, options));
  throwIfAborted(options.signal);
  const limits = options.transportLimits ?? defaultTransportLimits;
  validateTransportLimits(limits);
  const requestedResultLimits = options.resultTransportLimits ?? limits;
  const resultLimits = { ...requestedResultLimits };
  if (kind === 'extractAndComposeImport') {
    for (const key of Object.keys(compactExtractionResultLimits) as Array<keyof TransportLimits>)
      resultLimits[key] = Math.min(resultLimits[key], compactExtractionResultLimits[key]);
  }
  validateTransportLimits(resultLimits);
  const heapMb = options.childHeapMb ?? 1024;
  const rssLimitBytes = options.childRssLimitBytes ?? 1536 * 1024 ** 2;
  if (
    !Number.isSafeInteger(heapMb) ||
    heapMb < 16 ||
    heapMb > 2048 ||
    !Number.isSafeInteger(rssLimitBytes) ||
    rssLimitBytes <= 0
  )
    throw new Error('Invalid isolated process memory limit.');
  const memoryObservation = isGenerationMemoryObservation();
  const task = { kind, input };
  admitParentAllocation(limits.maxGraphBytes, kind, 'request', limits);
  measureTransportValue(task, kind, 'request', limits);
  if (kind === 'extractAndComposeImport') assertCompactExtractionInput(input);
  const owner = randomUUID();
  const directory = await mkdtemp(join(tmpdir(), 'source-operation-'));
  try {
    const request = await writeTransportValue(directory, owner, 'request', task, kind, limits, true);
    throwIfAborted(options.signal);
    const sibling = new URL('./child.js', import.meta.url);
    const entry = existsSync(sibling)
      ? sibling
      : new URL(
          './source-analysis/isolation/child.js',
          import.meta.resolve('@contentful/experience-design-system-backend-pipeline'),
        );
    const compileCache = process.env.NODE_COMPILE_CACHE ?? prepareCompileCacheDirectory();
    const result = await new Promise<import('./transport.js').TransportHandle>((resolve, reject) => {
      let outcome: IsolationReply | undefined;
      let failure: unknown;
      let rssBytes: number | undefined;
      let sessionNotified = false;
      let closed = false;
      let child: ReturnType<typeof fork>;
      try {
        child = fork(entry, [], {
          execArgv: memoryObservation
            ? process.execArgv.filter((argument) => !argument.startsWith('--input-type'))
            : [`--max-old-space-size=${heapMb}`],
          stdio: ['ignore', 'ignore', memoryObservation ? 'inherit' : 'ignore', 'ipc'],
          serialization: 'json',
          env: { ...process.env, ...(compileCache === undefined ? {} : { NODE_COMPILE_CACHE: compileCache }) },
        });
      } catch {
        reject(new SourceIsolationError({ reason: 'child-start', operation: kind, scope: 'process' }));
        return;
      }
      const abort = (): void => {
        if (child.connected) child.send({ kind: 'abort' }, () => {});
      };
      const onAbort = (): void => abort();
      child.on('message', (message: IsolationReply) => {
        if (!message || typeof message !== 'object') return;
        if (message.kind === 'memory') {
          if (Number.isSafeInteger(message.rssBytes) && message.rssBytes >= 0) {
            rssBytes = message.rssBytes;
            try {
              if (child.pid && !options.signal?.aborted && !failure && !outcome)
                options.onMemory?.({ pid: child.pid, rssBytes });
            } catch (error) {
              failure = error;
              abort();
            }
          }
          return;
        }
        if (message.kind === 'failure' || message.kind === 'result' || message.kind === 'operation-error') {
          outcome = message;
          return;
        }
        if (options.signal?.aborted || failure || outcome) return;
        if (message.kind === 'session-created') {
          if (
            kind !== 'extractAndComposeImport' ||
            message.owner !== owner ||
            !validSessionNotification(message) ||
            sessionNotified
          ) {
            failure = new SourceIsolationError({ reason: 'task-failed', operation: kind, scope: 'process' });
            abort();
            return;
          }
          sessionNotified = true;
          void (async () => {
            try {
              await options.onSessionCreated?.(message.sessionId);
              if (!closed && child.connected && !failure && !outcome && !options.signal?.aborted)
                child.send({ kind: 'session-ack', owner, requestId: message.requestId }, (error) => {
                  if (error && !closed) {
                    failure ??= new SourceIsolationError({ reason: 'child-exit', operation: kind, scope: 'process' });
                    abort();
                  }
                });
            } catch (error) {
              if (closed || failure || outcome || options.signal?.aborted) return;
              failure = error;
              abort();
            }
          })();
          return;
        }
        try {
          if (message.kind === 'preparation-progress') {
            const steps = boundPreparationProgress(message.steps);
            if (steps) {
              options.onPreparation?.(steps);
              if (kind === 'extractAndComposeImport') options.onImportProgress?.({ kind: 'preparation', steps });
            }
          } else if (message.kind === 'activity') options.onActivity?.(message.activity);
          else if (message.kind === 'progress') options.onProgress?.(message.progress);
          else if (message.kind === 'import-progress' && kind === 'extractAndComposeImport') {
            const progress = boundedImportProgress(message.progress);
            if (progress) options.onImportProgress?.(progress);
          }
        } catch (error) {
          failure = error;
          abort();
        }
      });
      child.on('error', () => {
        failure ??= new SourceIsolationError({ reason: 'child-start', operation: kind, scope: 'process' });
        abort();
      });
      child.on('close', (exitCode, signal) => {
        closed = true;
        options.signal?.removeEventListener('abort', onAbort);
        if (signal || exitCode !== 0)
          reject(
            new SourceIsolationError({
              reason: 'child-exit',
              operation: kind,
              scope: 'process',
              exitCode,
              signal,
              observedRssBytes: rssBytes,
            }),
          );
        else if (failure) reject(failure);
        else if (outcome?.kind === 'failure') reject(new SourceIsolationError(outcome.failure));
        else if (outcome?.kind === 'operation-error')
          reject(
            decodeSourceOperationError(outcome.error, kind) ??
              new SourceIsolationError({ reason: 'task-failed', operation: kind, scope: 'process' }),
          );
        else if (options.signal?.aborted) reject(createAbortError(options.signal.reason));
        else if (outcome?.kind === 'result') resolve(outcome.handle);
        else
          reject(
            new SourceIsolationError({
              reason: 'child-exit',
              operation: kind,
              scope: 'process',
              exitCode,
              signal,
              observedRssBytes: rssBytes,
            }),
          );
      });
      const start: IsolationStart = {
        kind: 'start',
        operation: kind,
        directory,
        owner,
        workerEntry: options.workerEntry.href,
        request,
        limits,
        resultLimits,
        writesSession: options.writesSession ?? false,
        heapMb,
        rssLimitBytes,
        memoryObservation,
        profileDirectory: importProfileDirectory(),
      };
      child.send(start, (error) => {
        if (error) {
          failure = new SourceIsolationError({ reason: 'child-start', operation: kind, scope: 'process' });
          abort();
        }
      });
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.signal?.aborted) onAbort();
    });
    throwIfAborted(options.signal);
    const value = await readTransportValue(directory, owner, 'result', result, kind, resultLimits, true);
    throwIfAborted(options.signal);
    return value as SourceAnalysisTasks[K]['output'];
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
