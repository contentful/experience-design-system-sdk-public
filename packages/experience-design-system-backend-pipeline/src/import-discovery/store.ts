import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CollectFilesResult } from '../persistence/src/types/collect-files-result.js';
import { canonicalSourceFactPath } from '../steps/extraction/src/candidates/bind-source-candidates.js';
import type { SourceEvidenceInventory } from '../steps/extraction/source-evidence/discovery.js';
import type { ImportDiscoveryHandle, ResolvedImportDiscovery } from './types.js';

const MAX_RECORD_BYTES = 8 * 1024 ** 2;
const MAX_PATH_GRAPH_BYTES = 3 * 1024 * 1024;
const inventoryArrays = ['selectedSourcePaths', 'files', 'packages', 'sourceMaps', 'omissions'] as const;

export function validateDiscoveryHandle(handle: ImportDiscoveryHandle): void {
  if (
    !handle ||
    handle.version !== 1 ||
    typeof handle.discoveryId !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(handle.discoveryId) ||
    typeof handle.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(handle.sha256) ||
    !Number.isSafeInteger(handle.fileCount) ||
    handle.fileCount < 0
  )
    throw new Error('Invalid discovery handle.');
}

export function discoveryCatalogueDirectory(discoveryId: string): string {
  if (!/^[a-f0-9-]{36}$/.test(discoveryId)) throw new Error('Invalid discovery handle.');
  return join(tmpdir(), `eds-import-discovery-${discoveryId}`);
}

export function assertDiscoveryReleaseIdentity(handle: ImportDiscoveryHandle): void {
  validateDiscoveryHandle(handle);
  const path = join(discoveryCatalogueDirectory(handle.discoveryId), 'inventory.sqlite');
  try {
    if (!lstatSync(path).isFile()) throw new Error('Discovery identity file changed.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare('SELECT * FROM completion').get();
    if (!row || row.sha256 !== handle.sha256 || row.selected !== handle.fileCount)
      throw new Error('Discovery identity does not match.');
  } finally {
    db.close();
  }
}

function addRecordHash(hash: ReturnType<typeof createHash>, seq: number, kind: string, value: string): void {
  hash.update(`${seq}:${kind.length}:${kind}:${Buffer.byteLength(value)}:`).update(value);
}

export function writeDiscoveryCatalogue(
  discoveryId: string,
  scan: CollectFilesResult,
  inventory: SourceEvidenceInventory,
): ImportDiscoveryHandle {
  const db = new DatabaseSync(join(discoveryCatalogueDirectory(discoveryId), 'inventory.sqlite'));
  try {
    db.exec('CREATE TABLE records(seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, value TEXT NOT NULL)');
    db.exec('BEGIN');
    const insert = db.prepare('INSERT INTO records(seq,kind,value) VALUES (?,?,?)');
    const hash = createHash('sha256');
    let seq = 0;
    const append = (kind: string, record: unknown): void => {
      const value = JSON.stringify(record);
      if (Buffer.byteLength(value) > MAX_RECORD_BYTES)
        throw new Error('Discovery inventory record exceeds the supported input budget.');
      insert.run(seq, kind, value);
      addRecordHash(hash, seq++, kind, value);
    };
    append('projectRoot', inventory.projectRoot);
    append('counts', scan.counts);
    append('warnings', scan.warnings);
    for (const path of scan.filePaths) append('selected', path);
    const header = Object.fromEntries(
      Object.entries(inventory).filter(([key]) => !inventoryArrays.includes(key as (typeof inventoryArrays)[number])),
    );
    append('inventory', header);
    for (const key of inventoryArrays) for (const record of inventory[key]) append(key, record);
    const handle: ImportDiscoveryHandle = {
      version: 1,
      discoveryId,
      sha256: hash.digest('hex'),
      fileCount: scan.filePaths.length,
    };
    db.exec('CREATE TABLE completion(sha256 TEXT NOT NULL, records INTEGER NOT NULL, selected INTEGER NOT NULL)');
    db.prepare('INSERT INTO completion VALUES (?,?,?)').run(handle.sha256, seq, handle.fileCount);
    db.exec('COMMIT');
    return handle;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}

export function readDiscoveryPaths(handle: ImportDiscoveryHandle, projectRoot: string): ResolvedImportDiscovery {
  validateDiscoveryHandle(handle);
  const directory = discoveryCatalogueDirectory(handle.discoveryId);
  const path = join(directory, 'inventory.sqlite');
  let before: ReturnType<typeof lstatSync>;
  try {
    if (!lstatSync(directory).isDirectory()) throw new Error();
    before = lstatSync(path);
    if (!before.isFile()) throw new Error();
  } catch {
    throw new Error('Discovery catalogue is unavailable. Scan the source folder again.');
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const complete = db.prepare('SELECT * FROM completion').get();
    if (!complete || complete.sha256 !== handle.sha256 || complete.selected !== handle.fileCount)
      throw new Error('Discovery identity does not match.');
    const sizes = db.prepare('SELECT MAX(length(CAST(value AS BLOB))) AS largest FROM records').get()!;
    if (Number(sizes.largest) > MAX_RECORD_BYTES)
      throw new Error('Discovery record exceeds the supported input budget.');
    const hash = createHash('sha256');
    let seq = 0;
    let pathBytes = 0;
    let storedRoot: string | undefined;
    const filePaths: string[] = [];
    const evidenceFilePaths: string[] = [];
    const appendPath = (paths: string[], path: string): void => {
      if (typeof path !== 'string') throw new Error('Invalid discovery path.');
      pathBytes += path.length * 8 + 64;
      if (pathBytes > MAX_PATH_GRAPH_BYTES)
        throw new Error('Discovery path projection exceeds the supported transport budget.');
      paths.push(path);
    };
    for (const row of db.prepare('SELECT seq,kind,value FROM records ORDER BY seq').iterate()) {
      if (row.seq !== seq || typeof row.kind !== 'string' || typeof row.value !== 'string')
        throw new Error('Discovery identity record order changed.');
      addRecordHash(hash, seq++, row.kind, row.value);
      if (row.kind === 'projectRoot') storedRoot = JSON.parse(row.value) as string;
      else if (row.kind === 'selected') appendPath(filePaths, JSON.parse(row.value) as string);
      else if (row.kind === 'files')
        appendPath(
          evidenceFilePaths,
          (JSON.parse(row.value) as SourceEvidenceInventory['files'][number]).canonicalPath,
        );
    }
    if (seq !== complete.records || hash.digest('hex') !== handle.sha256 || filePaths.length !== handle.fileCount)
      throw new Error('Discovery identity content changed.');
    if (storedRoot !== canonicalSourceFactPath(projectRoot)) throw new Error('Discovery project root does not match.');
    const after = lstatSync(path);
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw new Error('Discovery catalogue changed during admission.');
    return { filePaths, evidenceFilePaths };
  } finally {
    db.close();
  }
}
