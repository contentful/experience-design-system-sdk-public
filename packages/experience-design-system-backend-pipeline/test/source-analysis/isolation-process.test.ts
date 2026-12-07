import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { runIsolatedSourceAnalysis } from '../../src/source-analysis/isolation/run.js';

let directory: string;
let workerEntry: URL;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'isolated-source-fixture-'));
  const fixture = join(directory, 'worker.mjs');
  await writeFile(
    fixture,
    `import { parentPort, workerData } from 'node:worker_threads';
import { writeFileSync } from 'node:fs';
const mode = workerData.input.json ?? workerData.input.filePaths[0];
parentPort.postMessage({ kind: 'activity', activity: 'Working' });
if (mode === 'session' || mode === 'duplicate-session') {
  parentPort.on('message', (message) => {
    if (message.kind === 'abort') { parentPort.postMessage({ kind: 'error', error: { name: 'AbortError', message: 'cancelled' } }); parentPort.close(); }
    if (message.kind === 'session-ack') { parentPort.postMessage({ kind: 'result', result: 'acknowledged' }); parentPort.close(); }
  });
  parentPort.postMessage({ kind: 'session-created', requestId: 1, sessionId: 'fixture-session' });
  if (mode === 'duplicate-session') parentPort.postMessage({ kind: 'session-created', requestId: 1, sessionId: 'fixture-session' });
}
else if (mode === 'abort') process.kill(process.pid, 'SIGABRT');
else if (mode === 'oom') { const retained = []; while (true) retained.push(new Array(1000000).fill('xxxxxxxx')); }
else if (mode === 'error') { parentPort.postMessage({ kind: 'error', error: { name: 'Error', message: 'private-provider-payload' } }); parentPort.close(); }
else if (mode === 'large') { parentPort.postMessage({ kind: 'result', result: 'x'.repeat(1000000) }); parentPort.close(); }
else if (mode === 'wait') { parentPort.on('message', () => {}); }
else if (mode.startsWith('atomic:')) {
  const file = mode.slice(7);
  parentPort.on('message', () => {});
  setTimeout(() => { writeFileSync(file, 'committed'); parentPort.postMessage({ kind: 'result', result: 'saved' }); parentPort.close(); }, 150);
} else { parentPort.postMessage({ kind: 'result', result: { values: new Map([[1, Buffer.from('abc')]]), optional: undefined } }); parentPort.close(); }
`,
  );
  workerEntry = pathToFileURL(fixture);
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});
const run = (json: string, options: Partial<Parameters<typeof runIsolatedSourceAnalysis>[2]> = {}) =>
  runIsolatedSourceAnalysis('deduplicatePrompt', { json }, { workerEntry, ...options });

describe('fatal source isolation', () => {
  it('preserves complete captured source bytes and the canonical snapshot digest', async () => {
    const source = 'export const Card = () => <div>source bytes</div>;\n';
    const file = join(directory, 'Card.tsx');
    await writeFile(file, source);
    const captured = await runIsolatedSourceAnalysis(
      'capture',
      { projectRoot: directory, filePaths: [file] },
      { workerEntry: new URL('../../dist/src/source-analysis/worker.js', import.meta.url) },
    );
    const expectedHash = createHash('sha256').update(source).digest('hex');
    expect(captured.files).toContainEqual(
      expect.objectContaining({ textHash: expectedHash, captured: { kind: 'full', text: source } }),
    );
    const { digest, ...payload } = captured;
    expect(createHash('sha256').update(JSON.stringify(payload)).digest('hex')).toBe(digest);
  });
  it('returns complete structured output and forwards compact activity', async () => {
    const onActivity = vi.fn();
    let pid: number | undefined;
    expect(
      await run('success', {
        onActivity,
        onMemory: (observation) => {
          pid = observation.pid;
        },
      }),
    ).toEqual({ values: new Map([[1, new Uint8Array([97, 98, 99])]]), optional: undefined });
    expect(onActivity).toHaveBeenCalledWith('Working');
    expect(pid).toBeTypeOf('number');
    expect(() => process.kill(pid!, 0)).toThrow();
  });
  it.each(['abort', 'oom'])('keeps the parent alive after child %s and starts subsequent work', async (mode) => {
    await expect(run(mode, { childHeapMb: 48 })).rejects.toMatchObject({
      code: 'SOURCE_ISOLATION_FAILURE',
      failure: {
        reason: mode === 'abort' ? 'child-exit' : 'child-memory',
        operation: 'deduplicatePrompt',
        ...(mode === 'abort' ? { signal: 'SIGABRT' } : {}),
      },
    });
    expect(await run('success')).toHaveProperty('values');
  });
  it('curates worker errors without leaking their messages', async () => {
    await expect(run('error')).rejects.toMatchObject({ failure: { reason: 'task-failed' } });
  });
  it('refuses oversized output without returning partial success', async () => {
    await expect(run('large')).rejects.toMatchObject({ failure: { reason: 'result-too-large' } });
  });
  it('refuses oversized input before launching a child', async () => {
    const onMemory = vi.fn();
    await expect(run('x'.repeat(1000000), { onMemory })).rejects.toMatchObject({
      failure: { reason: 'request-too-large' },
    });
    expect(onMemory).not.toHaveBeenCalled();
  });
  it('joins after a progress consumer fails', async () => {
    let pid: number | undefined;
    await expect(
      run('wait', {
        onMemory: (observation) => {
          pid = observation.pid;
        },
        onActivity: () => {
          throw new Error('Consumer failed');
        },
      }),
    ).rejects.toThrow('Consumer failed');
    expect(() => process.kill(pid!, 0)).toThrow();
  });
  it('does not launch already cancelled work', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(run('success', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('joins read cancellation and ignores subsequent progress', async () => {
    const controller = new AbortController();
    const work = run('wait', { signal: controller.signal, onActivity: () => controller.abort() });
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('waits for atomic writes to join while fencing a cancelled result', async () => {
    const controller = new AbortController();
    const file = join(directory, 'atomic.txt');
    await expect(
      run('atomic:' + file, { writesSession: true, signal: controller.signal, onActivity: () => controller.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(file, 'utf8')).toBe('committed');
  });
  it('joins worker-start failure instead of leaving a child running', async () => {
    await expect(run('success', { workerEntry: pathToFileURL(join(directory, 'missing.mjs')) })).rejects.toMatchObject({
      failure: { reason: 'task-failed' },
    });
  });
});

describe('compact extraction session control', () => {
  const compact = (mode: string, options: Partial<Parameters<typeof runIsolatedSourceAnalysis>[2]> = {}) =>
    runIsolatedSourceAnalysis(
      'extractAndComposeImport',
      {
        dbPath: join(directory, 'unused.sqlite'),
        projectPath: directory,
        outDir: directory,
        promptOverrides: [],
        noCache: true,
        filePaths: [mode],
      },
      { workerEntry, writesSession: true, ...options },
    );
  it('waits for the acknowledged callback before the child returns', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let notified!: () => void;
    const notification = new Promise<void>((resolve) => {
      notified = resolve;
    });
    let complete = false;
    const work = compact('session', {
      onSessionCreated: async (sessionId) => {
        expect(sessionId).toBe('fixture-session');
        notified();
        await gate;
      },
    });
    void work.then(() => {
      complete = true;
    });
    await notification;
    expect(complete).toBe(false);
    finish();
    expect(await work).toBe('acknowledged');
  });
  it('joins callback cancellation while a late fulfillment cannot revive the child', async () => {
    const controller = new AbortController();
    let finish!: () => void;
    let pid: number | undefined;
    const work = compact('session', {
      signal: controller.signal,
      onMemory: (value) => {
        pid = value.pid;
      },
      onSessionCreated: () => {
        controller.abort();
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    });
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    expect(() => process.kill(pid!, 0)).toThrow();
    finish();
    await Promise.resolve();
    expect(() => process.kill(pid!, 0)).toThrow();
  });
  it('refuses duplicate session notifications', async () => {
    await expect(
      compact('duplicate-session', { onSessionCreated: () => new Promise<void>(() => {}) }),
    ).rejects.toMatchObject({ failure: { reason: 'task-failed', operation: 'extractAndComposeImport' } });
  });
  it.each(['abort', 'oom'])('keeps the host alive after the compact child %s', async (mode) => {
    await expect(compact(mode, { childHeapMb: 48 })).rejects.toMatchObject({
      failure: { operation: 'extractAndComposeImport', reason: mode === 'abort' ? 'child-exit' : 'child-memory' },
    });
    expect(await run('success')).toHaveProperty('values');
  });
});
