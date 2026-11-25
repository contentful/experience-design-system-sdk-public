import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CapturedSourceDescriptor } from './types.js';

export const SOURCE_VALIDATION_REVISION = 2;
export const SOURCE_CATALOG_FILE = `validated-catalog-v${SOURCE_VALIDATION_REVISION}.sqlite`;

export function catalogIdentity(directory: string): string {
  const stat = statSync(join(directory, SOURCE_CATALOG_FILE), { bigint: true });
  if (!stat.isFile()) throw new Error('Invalid verified source catalog');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
}
export interface SourceValidationReceipt {
  physicalIdentity: string;
  catalogIdentity: string;
}
export function readSourceValidationReceipt(
  db: DatabaseSync,
  descriptor: CapturedSourceDescriptor,
): SourceValidationReceipt | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_source_validation_receipts'").get())
    return undefined;
  const row = db
    .prepare(
      `SELECT descriptor_json,physical_identity,catalog_identity
    FROM session_source_validation_receipts WHERE store_id=? AND revision=?`,
    )
    .get(descriptor.handle.storeId, SOURCE_VALIDATION_REVISION);
  if (!row) return undefined;
  if (row.descriptor_json !== JSON.stringify(descriptor)) throw new Error('Changed verified source identity');
  return { physicalIdentity: String(row.physical_identity), catalogIdentity: String(row.catalog_identity) };
}
export function writeSourceValidationReceipt(
  db: DatabaseSync,
  descriptor: CapturedSourceDescriptor,
  receipt: SourceValidationReceipt,
  replace = false,
): void {
  if (replace)
    db.prepare('DELETE FROM session_source_validation_receipts WHERE store_id=? AND revision=?').run(
      descriptor.handle.storeId,
      SOURCE_VALIDATION_REVISION,
    );
  db.prepare(
    `INSERT INTO session_source_validation_receipts
    (store_id,revision,session_id,step_id,descriptor_json,physical_identity,catalog_identity)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(store_id,revision) DO NOTHING`,
  ).run(
    descriptor.handle.storeId,
    SOURCE_VALIDATION_REVISION,
    descriptor.handle.sessionId,
    descriptor.handle.extractionStepId,
    JSON.stringify(descriptor),
    receipt.physicalIdentity,
    receipt.catalogIdentity,
  );
}
