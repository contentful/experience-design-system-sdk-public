import { createHash } from 'node:crypto';
import { jsonValueIssue } from '@contentful/experience-design-system-types';
import { startImportWorkTiming } from '../profiling/work-timing.js';

export function backendContentDigest(value: unknown): string {
  const timing = startImportWorkTiming('evidence.context.digest');
  const measure = <T>(metric: 'recordValidationMs' | 'jsonEncodeMs' | 'logicalHashMs', action: () => T): T =>
    timing ? timing.measure(metric, action) : action();
  try {
    const issue = measure('recordValidationMs', () => jsonValueIssue(value));
    if (issue) throw new Error(issue.message);
    const hash = createHash('sha256');
    let pending = '';
    const update = (text: string): void => {
      measure('logicalHashMs', () => hash.update(text));
      timing?.count('hashUpdates');
      if (timing) timing.count('hashedBytes', Buffer.byteLength(text));
    };
    const emit = (text: string): void => {
      if (pending.length + text.length >= 16384) {
        if (pending) update(pending);
        pending = '';
        if (text.length >= 16384) update(text);
        else pending = text;
      } else pending += text;
    };
    const visit = (item: unknown): void => {
      timing?.count('recordVisits');
      if (Array.isArray(item)) {
        emit('[');
        item.forEach((child, index) => {
          if (index) emit(',');
          visit(child);
        });
        emit(']');
      } else if (item && typeof item === 'object') {
        emit('{');
        Object.keys(item)
          .sort()
          .forEach((key, index) => {
            if (index) emit(',');
            emit(JSON.stringify(key) + ':');
            visit((item as Record<string, unknown>)[key]);
          });
        emit('}');
      } else emit(JSON.stringify(item));
    };
    measure('jsonEncodeMs', () => visit(value));
    if (pending) update(pending);
    const digest = measure('logicalHashMs', () => hash.digest('hex'));
    timing?.end();
    return digest;
  } catch (error) {
    timing?.end('error');
    throw error;
  }
}
