import { registerCapturedExplorationView } from './captured-view-binding.js';
import { DatabaseSync } from 'node:sqlite';
import type { ExplorationSourceInput } from '@contentful/experience-design-system-types';
import type { CapturedExplorationViewBinding } from './captured-view-binding.js';
import {
  openCapturedSource,
  type CapturedSourceReader,
} from '../persistence/src/session/repositories/source-evidence-store/reader.js';
import { borrowCapturedExplorationSource } from './managed-source-projections.js';
import { profileImportSync } from '../profiling/import-profile.js';

const capturedAuthorities = new WeakMap<
  object,
  {
    reader: CapturedSourceReader;
    binding: CapturedExplorationViewBinding;
  }
>();
export const capturedProjectionAuthority = (value: unknown) =>
  value && typeof value === 'object' ? capturedAuthorities.get(value) : undefined;

export function withCapturedProjectionReference<T>(
  binding: CapturedExplorationViewBinding,
  read: (source: ExplorationSourceInput) => T,
): T {
  const db = new DatabaseSync(binding.dbPath, { readOnly: true });
  try {
    db.exec('BEGIN');
    try {
      const opened = profileImportSync('inventory.artifacts.open-captured-source', () =>
        openCapturedSource(db, binding.sessionId, binding.handle),
      );
      if (opened.readiness !== 'ready') throw new Error(`Captured projection binding unavailable: ${opened.reason}`);
      try {
        return opened.authority.withStableSnapshot(() => {
          const source = profileImportSync('inventory.artifacts.project-captured-source', () =>
            borrowCapturedExplorationSource(opened.authority),
          );
          const unregister = registerCapturedExplorationView(source, binding);
          capturedAuthorities.set(source, { reader: opened.authority, binding });
          try {
            return read(source);
          } finally {
            capturedAuthorities.delete(source);
            unregister();
          }
        });
      } finally {
        opened.authority.close();
      }
    } finally {
      db.exec('ROLLBACK');
    }
  } finally {
    db.close();
  }
}
