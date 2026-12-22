import type { DatabaseSync } from 'node:sqlite';
import { remoteComponentId, remoteSysIdSql } from './components.js';
import { withTransaction } from './shared/with-transaction.js';
import { signalId } from './shared/signal-id.js';

export const REMOTE_BINDINGS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS remote_bindings (
  session_id           TEXT NOT NULL,
  component_id         TEXT NOT NULL,
  remote_component_id  TEXT NOT NULL,
  basis                TEXT NOT NULL CHECK (basis IN ('name', 'shape')),
  PRIMARY KEY (session_id, component_id),
  UNIQUE (session_id, remote_component_id),
  FOREIGN KEY (session_id, component_id) REFERENCES components(session_id, component_id) ON DELETE CASCADE,
  FOREIGN KEY (session_id, remote_component_id) REFERENCES components(session_id, component_id) ON DELETE CASCADE
) WITHOUT ROWID;
`;

export type BindingBasis = 'name' | 'shape';

export interface RemoteBinding {
  componentId: string;
  remoteComponentId: string;
  basis: BindingBasis;
}

export interface HeldBinding {
  componentId: string;
  remoteComponentId: string;
}

export interface NameQualifier {
  componentId: string;
  qualifier: string;
}

export const exportKeySql = (alias: string): string =>
  `COALESCE((SELECT ${remoteSysIdSql('b.remote_component_id')} FROM remote_bindings b WHERE b.session_id = ${alias}.session_id AND b.component_id = ${alias}.component_id), ${alias}.name_qualifier || ${alias}.name, ${alias}.name)`;

export function replaceRemoteBindings(
  db: DatabaseSync,
  sessionId: string,
  bindings: readonly RemoteBinding[],
  held: readonly HeldBinding[],
  qualifiers: readonly NameQualifier[] = [],
): void {
  withTransaction(db, () => {
    db.prepare(
      'UPDATE raw_components SET name_qualifier = NULL WHERE session_id = ? AND name_qualifier IS NOT NULL',
    ).run(sessionId);
    const qualify = db.prepare(
      'UPDATE raw_components SET name_qualifier = ? WHERE session_id = ? AND component_id = ?',
    );
    for (const { componentId, qualifier } of qualifiers) qualify.run(qualifier, sessionId, componentId);
    db.prepare('DELETE FROM remote_bindings WHERE session_id = ?').run(sessionId);
    db.prepare("DELETE FROM component_signals WHERE session_id = ? AND category = 'binding'").run(sessionId);
    const insert = db.prepare(
      'INSERT INTO remote_bindings (session_id, component_id, remote_component_id, basis) VALUES (?, ?, ?, ?)',
    );
    for (const binding of bindings)
      insert.run(sessionId, binding.componentId, binding.remoteComponentId, binding.basis);
    const signal = db.prepare(
      `INSERT INTO component_signals (session_id, component_id, signal_id, category, reason, certainty, subject_id)
       VALUES (?, ?, ?, 'binding', 'ambiguous-remote-match', 'ambiguous', ?)`,
    );
    for (const { componentId, remoteComponentId: subject } of held)
      signal.run(sessionId, componentId, signalId('binding', subject, 'ambiguous-remote-match'), subject);
  });
}

export function boundComponentId(db: DatabaseSync, sessionId: string, remoteSysId: string): string | undefined {
  const row = db
    .prepare('SELECT component_id FROM remote_bindings WHERE session_id = ? AND remote_component_id = ?')
    .get(sessionId, remoteComponentId(remoteSysId)) as { component_id: string } | undefined;
  return row?.component_id;
}
