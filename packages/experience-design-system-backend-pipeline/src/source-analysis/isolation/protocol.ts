import { boundPreparationProgress, type PreparationStepProgress } from '../../profiling/preparation-progress.js';
import type { ExtractAndComposeProgress } from '../../orchestrators/run-extract-and-compose-session/types.js';
import type { ExtractionEndpointProgress } from '../../steps/extraction/src/types/contract.js';
import type { IsolationFailure } from './errors.js';
import type { TransportHandle, TransportLimits } from './transport.js';
import type { SourceOperationErrorEnvelope } from './operation-error.js';

export interface IsolationStart {
  kind: 'start';
  operation: string;
  directory: string;
  owner: string;
  workerEntry: string;
  request: TransportHandle;
  limits: TransportLimits;
  resultLimits?: TransportLimits;
  writesSession: boolean;
  heapMb: number;
  rssLimitBytes: number;
  memoryObservation?: boolean;
  profileDirectory?: string;
}

export type IsolationReply =
  | { kind: 'preparation-progress'; steps: readonly PreparationStepProgress[] }
  | { kind: 'session-created'; owner: string; requestId: number; sessionId: string }
  | { kind: 'import-progress'; progress: ExtractAndComposeProgress }
  | { kind: 'activity'; activity: string }
  | { kind: 'progress'; progress: ExtractionEndpointProgress }
  | { kind: 'result'; handle: TransportHandle }
  | { kind: 'failure'; failure: IsolationFailure }
  | { kind: 'operation-error'; error: SourceOperationErrorEnvelope }
  | { kind: 'memory'; rssBytes: number };

export interface SessionAcknowledgment {
  kind: 'session-ack';
  owner: string;
  requestId: number;
}

export function boundedImportProgress(value: unknown): ExtractAndComposeProgress | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const event = value as ExtractAndComposeProgress;
  if (event.kind === 'preparation') {
    const steps = boundPreparationProgress(event.steps);
    return steps ? { kind: 'preparation', steps } : undefined;
  }
  const activity = event.activity;
  if (activity !== undefined && typeof activity !== 'string') return undefined;
  const text = activity === undefined ? {} : { activity: activity.slice(0, 256) };
  if (
    event.kind === 'extract' &&
    [event.done, event.total, event.componentsSoFar].every((count) => Number.isSafeInteger(count) && count >= 0)
  )
    return { kind: 'extract', done: event.done, total: event.total, componentsSoFar: event.componentsSoFar, ...text };
  if (
    event.kind === 'source' &&
    typeof activity === 'string' &&
    ['validating', 'capturing', 'captured', 'publishing', 'complete'].includes(event.phase)
  )
    return { kind: 'source', phase: event.phase, activity: activity.slice(0, 256) };
  if (event.kind === 'composition' && ['resolving', 'cache-hit', 'done'].includes(event.phase))
    return { kind: 'composition', phase: event.phase, ...text };
  return undefined;
}
export function validSessionNotification(value: { requestId?: unknown; sessionId?: unknown }): boolean {
  return (
    value.requestId === 1 &&
    typeof value.sessionId === 'string' &&
    value.sessionId.length > 0 &&
    value.sessionId.length <= 256
  );
}
