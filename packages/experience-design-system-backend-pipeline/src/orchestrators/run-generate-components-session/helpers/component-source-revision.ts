import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  openCapturedSource,
  type CapturedSourceReader,
} from '../../../persistence/src/session/repositories/source-evidence-store/reader.js';

const PAGE = 100;

export interface SourceRevisions {
  revision(componentId: string): string | undefined;
  close(): void;
}

export function componentSourceRevision(store: CapturedSourceReader, componentId: string): string | undefined {
  const files: string[] = [];
  for (let offset: number | null = 0; offset !== null; ) {
    const page = store.ownerFiles(componentId, { offset, limit: PAGE });
    for (const { file } of page.entries) {
      if (file.textHash === null) return undefined;
      files.push(`${file.canonicalPath}:${file.textHash}`);
    }
    offset = page.nextOffset;
  }
  if (files.length === 0) return undefined;
  return createHash('sha256').update(JSON.stringify(files.sort())).digest('hex');
}

export function openSourceRevisions(db: DatabaseSync, sessionId: string): SourceRevisions | undefined {
  const opened = openCapturedSource(db, sessionId);
  if (opened.readiness !== 'ready') return undefined;
  const store = opened.authority;
  return { revision: (componentId) => componentSourceRevision(store, componentId), close: () => store.close() };
}
