import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CapturedSourceReader } from '../persistence/src/session/repositories/source-evidence-store/reader.js';

export function* capturedOutgoingClosure(
  reader: Pick<CapturedSourceReader, 'outgoing'>,
  seeds: ReadonlySet<string>,
  signal?: AbortSignal,
): Generator<string> {
  const directory = mkdtempSync(join(tmpdir(), 'captured-outgoing-'));
  const db = new DatabaseSync(join(directory, 'frontier.sqlite'));
  try {
    db.exec(`PRAGMA cache_size=-512; PRAGMA mmap_size=0; PRAGMA temp_store=FILE;
      CREATE TABLE pending (ordinal INTEGER PRIMARY KEY, pass INTEGER, target TEXT);
      CREATE INDEX pending_order ON pending(pass,ordinal);
      CREATE TABLE reached (file_id TEXT PRIMARY KEY) WITHOUT ROWID; BEGIN;`);
    const reach = db.prepare('INSERT OR IGNORE INTO reached VALUES (?)');
    const insert = db.prepare('INSERT INTO pending VALUES (?,?,?)');
    const next = db.prepare('SELECT ordinal,pass,target FROM pending ORDER BY pass,ordinal LIMIT 1');
    const remove = db.prepare('DELETE FROM pending WHERE ordinal=?');
    const enqueue = (fileId: string, pass: number, cursor: number) => {
      let offset: number | null = 0;
      while (offset !== null) {
        signal?.throwIfAborted();
        const page = reader.outgoing(fileId, offset, 100);
        for (const edge of page.entries)
          if (edge.targetFileId) insert.run(edge.ordinal, edge.ordinal > cursor ? pass : pass + 1, edge.targetFileId);
        offset = page.nextOffset;
      }
    };
    for (const seed of seeds) {
      signal?.throwIfAborted();
      if (reach.run(seed).changes) enqueue(seed, 0, -1);
    }
    let row;
    while ((row = next.get())) {
      signal?.throwIfAborted();
      const ordinal = Number(row.ordinal),
        pass = Number(row.pass),
        target = String(row.target);
      remove.run(ordinal);
      if (!reach.run(target).changes) continue;
      enqueue(target, pass, ordinal);
      yield target;
    }
  } finally {
    try {
      db.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
