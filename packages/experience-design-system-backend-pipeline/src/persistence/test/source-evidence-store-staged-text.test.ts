import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  beginCapturedSource,
  type CapturedSourceWriter,
} from '../src/session/repositories/source-evidence-store/writer.js';
import { createStep, getOrCreateSession, openPipelineDb, updateStep } from '../src/session/repositories/db.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const resources: Array<{ db: DatabaseSync; directory: string; writer: CapturedSourceWriter }> = [];
afterEach(() => {
  for (const resource of resources.splice(0)) {
    try {
      resource.writer.abort();
    } catch {
      // Published fixtures are removed with their private test directory.
    }
    resource.db.close();
    rmSync(resource.directory, { recursive: true, force: true });
  }
});
function setup(signal?: AbortSignal) {
  const directory = mkdtempSync(join(tmpdir(), 'staged-source-text-'));
  const db = openPipelineDb(join(directory, 'pipeline.sqlite'));
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const extractionStepId = createStep(db, sessionId, 'analyze extract', {});
  const writer = beginCapturedSource(db, { sessionId, extractionStepId, signal });
  const resource = { db, directory, sessionId, extractionStepId, writer };
  resources.push(resource);
  return resource;
}
function seal(writer: CapturedSourceWriter) {
  const capture = {
    schemaVersion: 1,
    projectRoot: '/example',
    captureId: 'example-capture',
    files: [],
    resolution: [],
    diagnostics: [],
    coverage: 'partial',
    extractionByteBinding: 'unverified',
  };
  return writer.finalize({
    capture: writer.encode({ ...capture, digest: hash(JSON.stringify(capture)) }),
    observations: writer.encode({ accepted: [], rejected: [] }),
    extractionByteBinding: 'unverified',
  });
}

describe('unpublished captured text leases', () => {
  it('provides writer-owned staged text access before source publication', () => {
    const { writer, db } = setup();
    expect(typeof writer.stageText).toBe('function');
    const handle = writer.stageText(['example\n']);
    const lease = writer.openStagedText(handle);
    try {
      expect(handle.textHash).toBe(hash('example\n'));
      expect(writer.stagedTextValue(handle)).toBe('example\n');
      expect(lease.readAll(8)).toBe('example\n');
      expect(db.prepare('SELECT count(*) AS n FROM session_source_envelopes').get()!.n).toBe(0);
    } finally {
      lease.close();
    }
  });
  it('retains exact full UTF16 text and line/offset order across surrogate and page boundaries', () => {
    const { writer } = setup();
    const text = 'x'.repeat(8191) + '😀\n' + '中\n'.repeat(32768) + '\ud800';
    const handle = writer.stageText([text.slice(0, 8192), text.slice(8192, 19001), text.slice(19001)]);
    expect(handle.codeUnits).toBe(text.length);
    expect(handle.utf8Bytes).toBe(Buffer.byteLength(text));
    expect(handle.textHash).toBe(hash(text));
    const lease = writer.openStagedText(handle);
    try {
      let offset: number | null = 0,
        recovered = '',
        line = 1;
      while (offset !== null) {
        const page = lease.page(offset, 100);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(64 * 1024);
        for (const chunk of page.entries) {
          expect(chunk.codeUnitOffset).toBe(recovered.length);
          expect(chunk.startLine).toBe(line);
          recovered += chunk.text;
          line += [...chunk.text].filter((character) => character === '\n').length;
          expect(chunk.endLine).toBe(line);
        }
        offset = page.nextOffset;
      }
      expect(recovered).toBe(text);
      expect(lease.readAll(handle.utf8Bytes)).toBe(text);
    } finally {
      lease.close();
    }
  });
  it('retains excerpt line coordinates without inventing original character offsets', () => {
    const { writer } = setup();
    const handle = writer.stageText(['alpha\n', 'beta\ud800'], { startLine: 31, codeUnitOffset: null });
    const lease = writer.openStagedText(handle);
    try {
      expect(lease.page().entries).toEqual([
        { text: 'alpha\nbeta\ud800', startLine: 31, endLine: 32, codeUnitOffset: null },
      ]);
    } finally {
      lease.close();
    }
  });
  it('preserves canonical staged file ordinals while associations replace metadata', () => {
    const { writer } = setup();
    const first = writer.stageText(['first']),
      second = writer.stageText(['second']);
    writer.stageFile('first', { text: first, roles: [] });
    writer.stageFile('second', { text: second, roles: [] });
    writer.stageFile('first', { text: first, roles: ['definition'] });
    expect([...writer.stagedFiles()].map(({ ordinal, key }) => [ordinal, key])).toEqual([
      [0, 'first'],
      [1, 'second'],
    ]);
    expect(writer.stagedTextValue(first)).toBe('first');
    expect(writer.stagedTextValue(second)).toBe('second');
  });
  it('rejects foreign, forged, changed descriptors and concurrent leases', () => {
    const { writer } = setup(),
      other = setup().writer,
      handle = writer.stageText(['first']);
    expect(() => other.openStagedText(handle)).toThrow('writer');
    expect(() => other.openStagedText({ ...handle, storeId: other.storeId })).toThrow('staged text');
    expect(() => writer.stagedTextValue({ ...handle, codeUnits: handle.codeUnits + 1 })).toThrow('staged text');
    const lease = writer.openStagedText(handle);
    expect(() => writer.openStagedText(handle)).toThrow('lease');
    lease.close();
    const reopened = writer.openStagedText(handle);
    reopened.close();
    expect(() => lease.page()).toThrow('closed');
  });
  it('rejects invalid pages and requires explicit admitted full-file UTF8 byte budgets', () => {
    const { writer } = setup(),
      handle = writer.stageText(['中'.repeat(8193)]),
      lease = writer.openStagedText(handle);
    try {
      expect(() => lease.page(-1)).toThrow('page');
      expect(() => lease.page(0, 101)).toThrow('page');
      expect(() => lease.readAll(handle.utf8Bytes - 1)).toThrow('budget');
      expect(() => lease.readAll(8 * 1024 * 1024 + 1)).toThrow('budget');
      expect(lease.readAll(handle.utf8Bytes)).toBe('中'.repeat(8193));
    } finally {
      lease.close();
    }
  });
  it('authenticates original text despite later writer appends and rejects data mutation', () => {
    const { writer } = setup(),
      text = 'x'.repeat(20000),
      handle = writer.stageText([text]),
      lease = writer.openStagedText(handle);
    writer.stageText(['other text'.repeat(2000)]);
    expect(lease.readAll(handle.utf8Bytes)).toBe(text);
    const path = join(writer.directory, 'records.jsonl'),
      bytes = readFileSync(path),
      marker = bytes.indexOf(Buffer.from('x'.repeat(20)));
    bytes[marker] = 'y'.charCodeAt(0);
    writeFileSync(path, bytes);
    expect(() => lease.page()).toThrow('Changed');
    lease.close();
  });
  it('fences mutation after the text record has been consumed before a page returns', () => {
    const controller = new AbortController(),
      { writer } = setup(controller.signal),
      handle = writer.stageText(['x'.repeat(20000)]),
      lease = writer.openStagedText(handle);
    const check = controller.signal.throwIfAborted.bind(controller.signal);
    let checks = 0,
      mutated = false;
    const guard = vi.spyOn(controller.signal, 'throwIfAborted').mockImplementation(() => {
      check();
      if (++checks === 6) {
        const path = join(writer.directory, 'records.jsonl'),
          bytes = readFileSync(path),
          marker = bytes.indexOf(Buffer.from('x'.repeat(20)));
        bytes[marker] = 'y'.charCodeAt(0);
        writeFileSync(path, bytes);
        mutated = true;
      }
    });
    try {
      expect(() => lease.page()).toThrow('physical identity');
      expect(mutated).toBe(true);
      expect(() => lease.page()).toThrow('closed');
    } finally {
      guard.mockRestore();
      lease.close();
    }
  });
  it('rejects oversized input chunks and invalid coordinates while closing producer iterators', () => {
    const { writer } = setup();
    let closed = false;
    function* chunks() {
      try {
        yield 'x'.repeat(65537);
      } finally {
        closed = true;
      }
    }
    expect(() => writer.stageText(chunks())).toThrow('chunk budget');
    expect(closed).toBe(true);
    expect(() => writer.stageText(['example'], { startLine: 0 })).toThrow('coordinates');
    expect(() => writer.stageText(['example'], { codeUnitOffset: -1 })).toThrow('coordinates');
    const empty = writer.stageText([]),
      lease = writer.openStagedText(empty);
    try {
      expect(lease.readAll(1)).toBe('');
      expect(empty.textHash).toBe(hash(''));
    } finally {
      lease.close();
    }
  });
  it('joins lease cleanup on close, seal, abort and cancellation', () => {
    for (const operation of ['seal', 'abort', 'cancel']) {
      const controller = new AbortController(),
        { writer } = setup(controller.signal),
        handle = writer.stageText(['example']),
        lease = writer.openStagedText(handle);
      if (operation === 'seal') seal(writer);
      else if (operation === 'abort') writer.abort();
      else controller.abort();
      expect(() => lease.page()).toThrow();
      expect(() => writer.openStagedText(handle)).toThrow();
      lease.close();
      writer.abort();
      expect(existsSync(writer.directory)).toBe(false);
    }
  });
  it('refuses oversized Unicode completion metadata before publishing source readiness', () => {
    const { writer, db, extractionStepId } = setup(),
      descriptor = seal(writer);
    expect(() =>
      writer.publish(descriptor, (handle) => {
        updateStep(
          db,
          extractionStepId,
          'complete',
          {
            sourceEnvelopeId: handle.envelopeId,
            sourceEnvelopeDigest: handle.digest,
            sourceExtractionStepId: String(handle.extractionStepId),
            extra: '中'.repeat(40000),
          },
          undefined,
          { withinTransaction: true },
        );
      }),
    ).toThrow('compact step metadata');
    expect(db.prepare('SELECT count(*) AS n FROM session_source_envelopes').get()!.n).toBe(0);
  });
  it('accepts completion metadata at the exact UTF8 byte boundary', () => {
    const { writer, db, extractionStepId } = setup(),
      descriptor = seal(writer);
    writer.publish(descriptor, (handle) => {
      const outputs = {
        sourceEnvelopeId: handle.envelopeId,
        sourceEnvelopeDigest: handle.digest,
        sourceExtractionStepId: String(handle.extractionStepId),
        extra: '',
      };
      const remaining = 65536 - Buffer.byteLength(JSON.stringify(outputs));
      outputs.extra = '中'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);
      expect(Buffer.byteLength(JSON.stringify(outputs))).toBe(65536);
      updateStep(db, extractionStepId, 'complete', outputs, undefined, { withinTransaction: true });
    });
    expect(db.prepare('SELECT status FROM steps WHERE id=?').get(extractionStepId)!.status).toBe('complete');
  });
});
