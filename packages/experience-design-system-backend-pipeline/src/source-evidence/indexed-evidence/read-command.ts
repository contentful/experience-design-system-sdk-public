import { existsSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { GRANTABLE_COMMAND_WORD } from '../../agents/helpers/read-command-grant.js';
import { parseAgentCallId } from '../../agents/services/run-agent-call.js';
import { recordAgentReads, type AgentRead } from '../../persistence/src/session/repositories/agent-reads.js';
import { getPipelineDbPath } from '../../persistence/src/session/helpers/pipeline-db-path.js';
import { runEvidenceReader } from './read.js';
import {
  MAX_READ_OPERATIONS,
  READ_SEPARATOR,
  SESSION_READ_REGISTRY,
  sessionOperationUsageLines,
} from './session-operations.js';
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

export function sessionReadUsage(
  command: string,
  operations: ReadonlyArray<SessionReadOperation['op']>,
  work: WorkAgent | false,
): string {
  const docs = SESSION_READ_REGISTRY.docs();
  return [
    ...SESSION_READ_REGISTRY.names.flatMap((name, index) =>
      operations.includes(name) ? [`${command} ${docs[index]}`] : [],
    ),
    ...sessionOperationUsageLines(command, work ? WORK_BUNDLES[work].reads : undefined),
  ].join('\n');
}

type ReadLog = Pick<AgentRead, 'op' | 'args' | 'bytes' | 'ms'>;

const line = (value: unknown): string => JSON.stringify(value) + '\n';
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function openSessionReader(dbPath: string, sessionId: string): SessionEvidenceReader {
  const referenceIds = process.env.EDS_GENERATION_REFERENCE_IDS;
  return SessionEvidenceReader.open(dbPath, sessionId, {
    generatedSince: process.env.EDS_GENERATION_STARTED_AT || undefined,
    referenceIds: referenceIds ? (JSON.parse(referenceIds) as string[]) : undefined,
    waits: process.env.EDS_GENERATION_WAIT === '1',
  });
}

const attemptedRequest = (op: string, args: readonly string[]): unknown =>
  op === 'validate' ? { op, args: args.slice(0, 1), draft: args.slice(1).join('\n') } : { op, args };

interface WorkPlan {
  assignment: unknown;
  reads: string[][];
}

const MODEL_WORK_READS = MAX_READ_OPERATIONS - 1;

interface WorkBundle {
  reads: string;
  plan: (reader: SessionEvidenceReader, subjectId: string) => WorkPlan;
}

const WORK_BUNDLES = {
  components: {
    reads: 'the reads every call needs (component, source page 1, and omissions when a prop has a proof)',
    plan: (reader, id) => {
      const { omissions, ...assignment } = reader.assignment(id);
      return { assignment, reads: [['component', id], ['source', id], ...(omissions ? [['omissions', id]] : [])] };
    },
  },
  'model-component': {
    reads: `the model read of each input to name (up to ${MODEL_WORK_READS})`,
    plan: (reader, id) => {
      const { key } = reader.assignment(id);
      const inputs = reader.derivableModelInputs(id);
      return {
        assignment: { id, key, inputs },
        reads: inputs.slice(0, MODEL_WORK_READS).map((name) => ['model', id, name]),
      };
    },
  },
} satisfies Record<string, WorkBundle>;

type WorkAgent = keyof typeof WORK_BUNDLES;

const workBundle = (agent: string): WorkBundle | undefined =>
  Object.hasOwn(WORK_BUNDLES, agent) ? WORK_BUNDLES[agent as WorkAgent] : undefined;

const runnerCall = () => parseAgentCallId(process.env.EDS_AGENT_CALL_ID ?? '');

function planWork(reader: SessionEvidenceReader, values: readonly string[]): WorkPlan {
  if (values.length) throw new Error('Unexpected trailing arguments; work takes no arguments');
  const call = runnerCall();
  if (!call) throw new Error('work needs a runner call');
  const bundle = workBundle(call.agent);
  if (!bundle)
    throw new Error(
      `No work bundle for agent ${call.agent}; bundles exist for ${Object.keys(WORK_BUNDLES).join(', ')}`,
    );
  return bundle.plan(reader, call.subjectId);
}

function operationSegments(args: readonly string[]): string[][] {
  const segments: string[][] = [[]];
  for (const arg of args) {
    if (arg === READ_SEPARATOR) segments.push([]);
    else segments.at(-1)!.push(arg);
  }
  if (segments.some((segment) => !segment.length))
    throw new Error(`Empty operation; write one operation between each ${READ_SEPARATOR}`);
  if (segments.filter(([operation]) => operation === 'work').length > 1)
    throw new Error('Expected at most one work per command');
  return segments;
}

const tooMany = (): Error => new Error(`Expected at most ${MAX_READ_OPERATIONS} operations per command`);

function timed(op: string, args: readonly string[], run: () => { request: unknown; result: unknown }) {
  const started = performance.now();
  let request: unknown = attemptedRequest(op, args);
  let frame: Record<string, unknown>;
  try {
    const answer = run();
    request = answer.request;
    frame = { op, args, result: answer.result };
  } catch (error) {
    frame = { op, args, error: message(error) };
  }
  const text = line(frame);
  return {
    text,
    ok: 'result' in frame,
    log: { op, args: request, bytes: Buffer.byteLength(text), ms: performance.now() - started },
  };
}

function runOperation(reader: SessionEvidenceReader, [operation, ...values]: readonly string[]) {
  const request = SESSION_READ_REGISTRY.validate(SESSION_READ_REGISTRY.parseArguments(operation, values));
  return { request, result: SESSION_READ_REGISTRY.dispatch(reader, request) };
}

function runFramed(
  sessionId: string,
  dbPath: string,
  args: readonly string[],
): ReadCommandOutput & { logs: ReadLog[] } {
  const segments = operationSegments(args);
  if (segments.length > MAX_READ_OPERATIONS) throw tooMany();
  const reader = openSessionReader(dbPath, sessionId);
  const frames: Array<ReturnType<typeof timed>> = [];
  try {
    const workValues = segments.find(([operation]) => operation === 'work')?.slice(1);
    let plan: WorkPlan | undefined;
    const work =
      workValues &&
      timed('work', workValues, () => {
        plan = planWork(reader, workValues);
        return { request: { op: 'work' }, result: { assignment: plan.assignment } };
      });
    if (segments.length - (work ? 1 : 0) + (plan?.reads.length ?? 0) > MAX_READ_OPERATIONS) throw tooMany();
    for (const [operation, ...values] of segments) {
      if (operation !== 'work') {
        frames.push(timed(operation!, values, () => runOperation(reader, [operation!, ...values])));
        continue;
      }
      frames.push(work!);
      for (const [op, ...rest] of plan?.reads ?? [])
        frames.push(timed(op!, rest, () => runOperation(reader, [op!, ...rest])));
    }
  } finally {
    reader.close();
  }
  return {
    stdout: frames.map((frame) => frame.text).join(''),
    stderr: '',
    exitCode: frames.some((frame) => frame.ok) ? 0 : 1,
    logs: frames.map((frame) => frame.log),
  };
}

function runSessionReader(
  sessionId: string,
  dbPath: string,
  args: readonly string[],
): { request: unknown; result: unknown } {
  const [operation, ...values] = args;
  if (operation === 'help') {
    if (values.length) throw new Error('Unexpected trailing arguments; help takes no arguments');
    const call = runnerCall();
    const work = call && workBundle(call.agent)?.reads;
    const command = sessionReadCommand();
    return {
      request: { op: 'help' },
      result: {
        usage: [...SESSION_READ_REGISTRY.usage(command), ...sessionOperationUsageLines(command, work)],
      },
    };
  }
  const reader = openSessionReader(dbPath, sessionId);
  try {
    return runOperation(reader, args);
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

function sessionRead(
  sessionId: string,
  dbPath: string,
  args: readonly string[],
): ReadCommandOutput & { logs: ReadLog[] } {
  if (args.includes(READ_SEPARATOR) || args[0] === 'work') {
    try {
      return runFramed(sessionId, dbPath, args);
    } catch (error) {
      return { stdout: '', stderr: line({ error: message(error) }), exitCode: 1, logs: [] };
    }
  }
  const started = performance.now();
  let request: unknown = attemptedRequest(String(args[0] ?? ''), args.slice(1));
  const output = answer(() => {
    const run = runSessionReader(sessionId, dbPath, args);
    request = run.request;
    return run.result;
  });
  const log = { op: String(args[0] ?? ''), args: request, bytes: Buffer.byteLength(output.stdout || output.stderr) };
  return { ...output, logs: args[0] === 'help' ? [] : [{ ...log, ms: performance.now() - started }] };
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
  const { logs, ...output } = sessionRead(sessionId, dbPath, args);
  write?.(output);
  try {
    const callId = process.env.EDS_AGENT_CALL_ID || null;
    recordAgentReads(
      dbPath,
      logs.map((log) => ({
        sessionId,
        callId,
        ...log,
        args: JSON.parse(JSON.stringify(log.args, draftSize)) as unknown,
      })),
    );
  } catch (error) {
    const warning = line({ warning: `Read log not written: ${message(error)}` });
    write?.({ stdout: '', stderr: warning, exitCode: output.exitCode });
    output.stderr += warning;
  }
  return output;
}
