import { parentPort, workerData } from 'node:worker_threads';
import { encodeSourceOperationError } from '../source-analysis/isolation/operation-error.js';
import { executeDiscoveryTask } from './operations.js';

const task = workerData as Parameters<typeof executeDiscoveryTask>[0];
try {
  parentPort?.postMessage({ kind: 'activity', activity: 'Discovering source files and surrounding evidence…' });
  parentPort?.postMessage({ kind: 'result', result: executeDiscoveryTask(task) });
} catch (error) {
  parentPort?.postMessage({ kind: 'error', error: encodeSourceOperationError(error, task.kind) });
}
