import { collectFiles } from '../persistence/src/helpers/collect-files/collect-files.js';
import { discoverSourceEvidence } from '../steps/extraction/source-evidence/discovery.js';
import { readDiscoveryPaths, writeDiscoveryCatalogue } from './store.js';
import type { ImportDiscoveryTasks } from './types.js';

type Task = {
  [K in keyof ImportDiscoveryTasks]: { kind: K; input: ImportDiscoveryTasks[K]['input'] };
}[keyof ImportDiscoveryTasks];

export function executeDiscoveryTask(task: Task): ImportDiscoveryTasks[keyof ImportDiscoveryTasks]['output'] {
  let result: ImportDiscoveryTasks[keyof ImportDiscoveryTasks]['output'];
  if (task.kind === 'discoverImportSource') {
    const collected = collectFiles(task.input.projectRoot);
    if (!collected.ok) result = { ok: false, failure: collected.failure };
    else {
      const inventory = discoverSourceEvidence({
        projectRoot: task.input.projectRoot,
        filePaths: collected.result.filePaths,
      });
      result = {
        ok: true,
        counts: collected.result.counts,
        warnings: collected.result.warnings,
        discoveryHandle: writeDiscoveryCatalogue(task.input.discoveryId, collected.result, inventory),
      };
    }
  } else result = readDiscoveryPaths(task.input.handle, task.input.projectRoot);
  return result;
}
