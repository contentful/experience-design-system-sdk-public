import { existsSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { GRANTABLE_COMMAND_WORD } from '../../agents/helpers/read-command-grant.js';
import { recordAgentRead } from '../../persistence/src/session/repositories/agent-reads.js';
import { getPipelineDbPath } from '../../persistence/src/session/helpers/pipeline-db-path.js';
import { runEvidenceReader } from './read.js';
import { SESSION_READ_REGISTRY } from './session-operations.js';
import { SessionEvidenceReader } from './session-reader.js';
import type { SessionReadOperation } from './types.js';

export interface ReadCommandOutput {
  stdout: string;
  stderr: string;
  exitCode: 0 | 1;
}

export function sessionReadCommand(
  node = process.execPath,
  script = fileURLToPath(new URL('../../../tools/read.mjs', import.meta.url)),
): string {
  for (const path of [node, script])
    if (!GRANTABLE_COMMAND_WORD.test(path))
      throw new Error(
        `Cannot grant the read command to agents: ${path} must use only letters, digits and . _ / @ + - (no spaces, backslashes or colons)`,
      );
  return `${node} ${script}`;
}

export function sessionReadUsage(command: string, operations: ReadonlyArray<SessionReadOperation['op']>): string {
  const docs = SESSION_READ_REGISTRY.docs();
  return SESSION_READ_REGISTRY.names
    .flatMap((name, index) => (operations.includes(name) ? [`${command} ${docs[index]}`] : []))
    .join('\n');
}

const line = (value: unknown): string => JSON.stringify(value) + '\n';
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function runSessionReader(
  sessionId: string,
  dbPath: string,
  args: readonly string[],
  readInput: () => string,
): { request: unknown; result: unknown } {
  const [operation, ...values] = args;
  if (operation === 'help') {
    if (values.length) throw new Error('Unexpected trailing arguments; help takes no arguments');
    return {
      request: { op: 'help' },
      result: {
        usage: SESSION_READ_REGISTRY.usage(sessionReadCommand()),
      },
    };
  }
  if (operation === 'batch' && values.length)
    throw new Error('Unexpected trailing arguments; batch takes one JSON envelope on stdin');
  const request =
    operation === 'batch'
      ? SESSION_READ_REGISTRY.validateBatch(JSON.parse(readInput()) as unknown)
      : SESSION_READ_REGISTRY.validate(SESSION_READ_REGISTRY.parseArguments(operation, values));
  const referenceIds = process.env.EDS_GENERATION_REFERENCE_IDS;
  const reader = SessionEvidenceReader.open(
    dbPath,
    sessionId,
    process.env.EDS_GENERATION_STARTED_AT || undefined,
    referenceIds ? (JSON.parse(referenceIds) as string[]) : undefined,
  );
  try {
    return {
      request,
      result:
        operation === 'batch'
          ? SESSION_READ_REGISTRY.dispatchBatch(reader, request)
          : SESSION_READ_REGISTRY.dispatch(reader, request),
    };
  } finally {
    reader.close();
  }
}

export interface ReadCommandIo {
  write?: (output: ReadCommandOutput) => void;
  readInput?: () => string;
}

function answer(run: () => unknown): ReadCommandOutput {
  try {
    return { stdout: line(run()), stderr: '', exitCode: 0 };
  } catch (error) {
    return { stdout: '', stderr: line({ error: message(error) }), exitCode: 1 };
  }
}

function draftSize(key: string, value: unknown): unknown {
  return key === 'draft' && typeof value === 'string'
    ? { lines: value ? value.split('\n').length : 0, bytes: Buffer.byteLength(value) }
    : value;
}

export function readCommand(
  args: readonly string[],
  { write, readInput = () => readFileSync(0, 'utf8') }: ReadCommandIo = {},
): ReadCommandOutput {
  const sessionId = process.env.EDS_SESSION_ID;
  const dbPath = getPipelineDbPath();
  if (!sessionId || !existsSync(dbPath)) {
    const output = answer(() => {
      if (sessionId) throw new Error(`Session database not found: ${dbPath}`);
      return runEvidenceReader(args, readInput);
    });
    write?.(output);
    return output;
  }
  const started = performance.now();
  let request: unknown =
    args[0] === 'validate'
      ? { op: args[0], args: args.slice(1, 2), draft: args.slice(2).join('\n') }
      : { op: args[0], args: args.slice(1) };
  const output = answer(() => {
    const run = runSessionReader(sessionId, dbPath, args, readInput);
    request = run.request;
    return run.result;
  });
  const ms = performance.now() - started;
  write?.(output);
  if (args[0] === 'help') return output;
  try {
    recordAgentRead(dbPath, {
      sessionId,
      callId: process.env.EDS_AGENT_CALL_ID || null,
      op: String(args[0] ?? ''),
      args: JSON.parse(JSON.stringify(request, draftSize)) as unknown,
      bytes: Buffer.byteLength(output.stdout || output.stderr),
      ms,
    });
  } catch (error) {
    const warning = line({ warning: `Read log not written: ${message(error)}` });
    write?.({ stdout: '', stderr: warning, exitCode: output.exitCode });
    output.stderr += warning;
  }
  return output;
}
