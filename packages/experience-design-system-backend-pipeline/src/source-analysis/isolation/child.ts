import { withGenerationMemoryObservation, observeGenerationMemoryBound } from '../../memory/generation-memory-mode.js';
import { withImportProfileDirectory } from '../../profiling/import-profile.js';
import { boundPreparationProgress } from '../../profiling/preparation-progress.js';
import { Worker } from 'node:worker_threads';
import { SourceIsolationError } from './errors.js';
import { readTransportValue, writeTransportValue } from './transport.js';
import {
  boundedImportProgress,
  validSessionNotification,
  type IsolationReply,
  type IsolationStart,
  type SessionAcknowledgment,
} from './protocol.js';
import type { SourceAnalysisTask, SourceAnalysisReply } from '../types.js';
import { decodeSourceOperationError, type SourceOperationErrorEnvelope } from './operation-error.js';
import type { IsolationFailure } from './errors.js';

let worker: Worker | undefined;
let start: IsolationStart | undefined;
let cancelled = false;
let settled = false;
let timer: ReturnType<typeof setInterval> | undefined;
let sendingProgress = false;
let sessionNotified = false;
let sessionPending = false;
let pendingProgress:
  | Extract<IsolationReply, { kind: 'activity' | 'progress' | 'import-progress' | 'memory' | 'preparation-progress' }>
  | undefined;

const send = (reply: IsolationReply): void => {
  if (!process.connected || settled) return;
  if (
    reply.kind === 'activity' ||
    reply.kind === 'progress' ||
    reply.kind === 'import-progress' ||
    reply.kind === 'memory' ||
    reply.kind === 'preparation-progress'
  ) {
    if (sendingProgress) {
      pendingProgress = reply;
      return;
    }
    sendingProgress = true;
    process.send?.(reply, () => {
      sendingProgress = false;
      const next = pendingProgress;
      pendingProgress = undefined;
      if (next) send(next);
    });
  }
};

const finish = async (reply?: IsolationReply): Promise<void> => {
  if (settled) return;
  settled = true;
  if (timer) clearInterval(timer);
  try {
    await worker?.terminate();
  } catch {
    reply = {
      kind: 'failure',
      failure: { reason: 'task-failed', operation: start?.operation ?? 'source', scope: 'process' },
    };
  }
  if (reply && process.connected) {
    await new Promise<void>((resolve) => process.send?.(reply, () => resolve()));
  }
  if (process.connected) process.disconnect?.();
};

const cancel = (): void => {
  cancelled = true;
  sessionPending = false;
  if (!worker) return;
  if (start?.writesSession) worker.postMessage({ kind: 'abort' });
  else void finish();
};

process.on('disconnect', cancel);
process.on('message', (message: IsolationStart | SessionAcknowledgment | { kind: 'abort' }) => {
  if (message.kind === 'abort') {
    cancel();
    return;
  }
  if (message.kind === 'session-ack') {
    if (
      !settled &&
      !cancelled &&
      sessionPending &&
      start?.operation === 'extractAndComposeImport' &&
      message.owner === start.owner &&
      message.requestId === 1
    ) {
      sessionPending = false;
      worker?.postMessage({ kind: 'session-ack', requestId: 1 });
    }
    return;
  }
  if (start || message.kind !== 'start') return;
  start = message;
  const execute = () =>
    message.memoryObservation ? withGenerationMemoryObservation(() => launch(message)) : launch(message);
  void (message.profileDirectory ? withImportProfileDirectory(message.profileDirectory, execute) : execute()).catch(
    (error: unknown) =>
      finish({
        kind: 'failure',
        failure:
          error instanceof SourceIsolationError
            ? error.failure
            : { reason: 'task-failed', operation: message.operation, scope: 'process' },
      }),
  );
});

async function launch(request: IsolationStart): Promise<void> {
  const task = (await readTransportValue(
    request.directory,
    request.owner,
    'request',
    request.request,
    request.operation,
    request.limits,
  )) as SourceAnalysisTask;
  if (cancelled) {
    await finish();
    return;
  }
  const input = task.input;
  worker = new Worker(new URL(request.workerEntry), {
    workerData: { ...task, generationMemoryObservation: request.memoryObservation },
    ...(request.memoryObservation ? {} : { resourceLimits: { maxOldGenerationSizeMb: request.heapMb } }),
    ...('dbPath' in input ? { env: { ...process.env, EDS_PIPELINE_DB_PATH: input.dbPath } } : {}),
  });
  send({ kind: 'memory', rssBytes: process.memoryUsage.rss() });
  timer = setInterval(() => {
    const rss = process.memoryUsage.rss();
    send({ kind: 'memory', rssBytes: rss });
    if (
      rss > request.rssLimitBytes &&
      !observeGenerationMemoryBound({
        bound: 'child-pressure',
        scope: 'process',
        operation: request.operation,
        observedBytes: rss,
        limitBytes: request.rssLimitBytes,
      }) &&
      !request.writesSession
    )
      void finish({
        kind: 'failure',
        failure: {
          reason: 'child-pressure',
          operation: request.operation,
          scope: 'process',
          observedRssBytes: rss,
          limitBytes: request.rssLimitBytes,
        },
      });
  }, 200);
  worker.on(
    'message',
    (
      message:
        | SourceAnalysisReply<keyof import('../types.js').SourceAnalysisTasks>
        | { kind: 'isolation-failure'; failure: IsolationFailure },
    ) => {
      if (settled || (cancelled && !request.writesSession)) return;
      switch (message.kind) {
        case 'session-created':
          if (cancelled) break;
          if (
            request.operation !== 'extractAndComposeImport' ||
            sessionNotified ||
            !validSessionNotification(message)
          ) {
            void finish({
              kind: 'failure',
              failure: { reason: 'task-failed', operation: request.operation, scope: 'process' },
            });
            break;
          }
          sessionNotified = true;
          sessionPending = true;
          if (process.connected)
            process.send?.(
              { kind: 'session-created', owner: request.owner, requestId: 1, sessionId: message.sessionId },
              (error) => {
                if (error) cancel();
              },
            );
          else cancel();
          break;
        case 'import-progress': {
          if (cancelled || request.operation !== 'extractAndComposeImport') break;
          const progress = boundedImportProgress(message.progress);
          if (progress) send({ kind: 'import-progress', progress });
          break;
        }
        case 'preparation-progress': {
          const steps = boundPreparationProgress(message.steps);
          if (!cancelled && steps) send({ kind: 'preparation-progress', steps });
          break;
        }
        case 'activity':
          if (!cancelled) send({ kind: 'activity', activity: message.activity.slice(0, 256) });
          break;
        case 'progress': {
          if (cancelled) break;
          const progress = message.progress;
          if (
            [progress.filesProcessed, progress.totalFiles, progress.componentsFound].every(
              (value) => Number.isSafeInteger(value) && value >= 0,
            )
          ) {
            send({
              kind: 'progress',
              progress: {
                phase: 'extract',
                filesProcessed: progress.filesProcessed,
                totalFiles: progress.totalFiles,
                componentsFound: progress.componentsFound,
                ...(progress.activity ? { activity: progress.activity.slice(0, 256) } : {}),
              },
            });
          }
          break;
        }
        case 'error':
          if (cancelled && message.error.name === 'AbortError') void finish();
          else if (decodeSourceOperationError(message.error, request.operation))
            void finish({ kind: 'operation-error', error: message.error as SourceOperationErrorEnvelope });
          else
            void finish({
              kind: 'failure',
              failure: { reason: 'task-failed', operation: request.operation, scope: 'process' },
            });
          break;
        case 'isolation-failure':
          void finish({ kind: 'failure', failure: message.failure });
          break;
        case 'result':
          worker?.removeAllListeners('message');
          void (async () => {
            if (cancelled) {
              await finish();
              return;
            }
            const handle = await writeTransportValue(
              request.directory,
              request.owner,
              'result',
              message.result,
              request.operation,
              request.resultLimits ?? request.limits,
            );
            await finish({ kind: 'result', handle });
          })().catch((error: unknown) =>
            finish({
              kind: 'failure',
              failure:
                error instanceof SourceIsolationError
                  ? error.failure
                  : { reason: 'task-failed', operation: request.operation, scope: 'result' },
            }),
          );
          break;
      }
    },
  );
  worker.on('error', (error: Error & { code?: string }) => {
    void finish({
      kind: 'failure',
      failure: {
        reason: error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'child-memory' : 'task-failed',
        operation: request.operation,
        scope: 'process',
        observedRssBytes: process.memoryUsage.rss(),
        limitBytes: request.rssLimitBytes,
      },
    });
  });
  worker.on('exit', () => {
    if (!settled && worker?.listenerCount('message'))
      void finish({
        kind: 'failure',
        failure: { reason: 'task-failed', operation: request.operation, scope: 'process' },
      });
  });
}
