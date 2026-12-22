import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { shellArgument } from '../../helpers/shell-argument.js';
import { recordAgentRead } from '../../persistence/src/session/repositories/agent-reads.js';
import { getPipelineDbPath } from '../../persistence/src/session/helpers/pipeline-db-path.js';
import { runEvidenceReader } from './read.js';
import { SESSION_READ_REGISTRY } from './session-operations.js';
import { SessionEvidenceReader } from './session-reader.js';

export interface ReadCommandOutput {
  stdout: string;
  stderr: string;
  exitCode: 0 | 1;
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
        usage: SESSION_READ_REGISTRY.usage(
          [process.execPath, process.argv[1] ?? 'read.mjs'].map(shellArgument).join(' '),
        ),
      },
    };
  }
  if (operation === 'batch' && values.length)
    throw new Error('Unexpected trailing arguments; batch takes one JSON envelope on stdin');
  const request =
    operation === 'batch'
      ? SESSION_READ_REGISTRY.validateBatch(JSON.parse(readInput()) as unknown)
      : SESSION_READ_REGISTRY.validate(SESSION_READ_REGISTRY.parseArguments(operation, values));
  const reader = SessionEvidenceReader.open(dbPath, sessionId);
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

export function readCommand(
  args: readonly string[],
  readInput: () => string = () => readFileSync(0, 'utf8'),
): ReadCommandOutput {
  const sessionId = process.env.EDS_SESSION_ID;
  if (!sessionId) {
    try {
      return { stdout: line(runEvidenceReader(args, readInput)), stderr: '', exitCode: 0 };
    } catch (error) {
      return { stdout: '', stderr: line({ error: message(error) }), exitCode: 1 };
    }
  }
  const dbPath = getPipelineDbPath();
  const started = performance.now();
  let request: unknown = { op: args[0], args: args.slice(1) };
  let output: ReadCommandOutput;
  try {
    const run = runSessionReader(sessionId, dbPath, args, readInput);
    request = run.request;
    output = { stdout: line(run.result), stderr: '', exitCode: 0 };
  } catch (error) {
    output = { stdout: '', stderr: line({ error: message(error) }), exitCode: 1 };
  }
  if (args[0] === 'help') return output;
  try {
    recordAgentRead(dbPath, {
      sessionId,
      callId: process.env.EDS_AGENT_CALL_ID || null,
      op: String(args[0] ?? ''),
      args: request,
      bytes: Buffer.byteLength(output.stdout || output.stderr),
      ms: performance.now() - started,
    });
  } catch (error) {
    output.stderr += line({ warning: `Read log not written: ${message(error)}` });
  }
  return output;
}
