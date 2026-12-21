import { profileImportSync } from '../../../../profiling/import-profile.js';
import type { DatabaseSync } from 'node:sqlite';
import type { RawComponentDefinition } from '../../../../steps/extraction/src/types/component.js';
import type { SourceEvidenceHandle } from './db.js';
import type { CapturedSourceHandle } from './source-evidence-store/types.js';
import { SOURCE_UNIT_BYTES } from './source-evidence-store/types.js';
import { openCapturedSource, type CapturedSourceReader } from './source-evidence-store/reader.js';
import {
  createCapturedClosureSource,
  validateSavedSourceClosure,
  type CapturedClosureSource,
} from './source-closure-binding.js';
import {
  createGenerationHashBindings,
  type GenerationHashBindings,
} from '../../../../source-evidence/generation-captured-source/hash-lookup.js';
import { GenerationCapturedSource } from '../../../../source-evidence/generation-captured-source/index.js';
import { bindSourceCandidatesWithBindings } from '../../../../steps/extraction/src/candidates/bind-source-candidates.js';
import { mapSourceObservationLocations } from '../../../../steps/extraction/src/component-facts/map-source-observation-locations.js';
import { hasBoundComponentDeclaration } from '../../../../steps/extraction/src/component-facts/component-declaration-binding.js';
import { validateSavedFieldReplay } from './field-replay-binding.js';
import { validateSavedInputOutput } from './input-output-binding.js';
import { bindSavedSourceReferences } from './source-reference-binding.js';

type ExpectedCompletedSource = Pick<SourceEvidenceHandle, 'envelopeId' | 'digest' | 'extractionStepId'>;
type ReadOptions = { storageDirectory?: string; signal?: AbortSignal };
type ComponentFacts = NonNullable<RawComponentDefinition['componentFacts']>;

interface ManagedRawSourceRead {
  readonly handle: Readonly<CapturedSourceHandle>;
  assertCurrent(): void;
  candidateDigest(componentId: string): string | undefined;
  bindFacts(facts: ComponentFacts): ComponentFacts;
  bindCandidates<T extends RawComponentDefinition>(component: T): T;
  close(): void;
}
export type ManagedRawSourceOpen =
  | { kind: 'managed'; source: ManagedRawSourceRead }
  | { kind: 'absent'; reason: string };

const ABSENT_SOURCE_REASONS = new Set(['completed-extraction-step-unavailable', 'saved-source-envelope-unavailable']);

const TRANSIENT_SQLITE_CODES = new Set([5, 6, 7, 10, 13]);
const TRANSIENT_SYSTEM_CODES = new Set([
  'EMFILE',
  'ENFILE',
  'EBUSY',
  'EAGAIN',
  'ENOMEM',
  'ENOSPC',
  'EIO',
  'EACCES',
  'EPERM',
]);

function isTransientOrBug(error: unknown): boolean {
  if (error instanceof TypeError || error instanceof ReferenceError) return true;
  if (typeof error !== 'object' || error === null) return false;
  const { errcode, code } = error as { errcode?: unknown; code?: unknown };
  return (
    (typeof errcode === 'number' && TRANSIENT_SQLITE_CODES.has(errcode & 0xff)) ||
    (typeof code === 'string' && TRANSIENT_SYSTEM_CODES.has(code))
  );
}

export class SourceStoreUnavailableError extends Error {
  override readonly name = 'SourceStoreUnavailableError';
  constructor(
    readonly sessionId: string,
    readonly reason: string,
  ) {
    super(`Saved source evidence for session ${sessionId} can't be read (${reason}). Run extraction again.`);
  }
}

function createRead(authority: CapturedSourceReader, options: ReadOptions): ManagedRawSourceRead {
  let closed = false;
  let closure: CapturedClosureSource | undefined;
  let hashes: GenerationHashBindings | undefined;
  const replay = new GenerationCapturedSource(authority, { signal: options.signal });
  const assertCurrent = () => {
    if (closed) throw new Error('Managed raw source reader is closed');
    options.signal?.throwIfAborted();
    authority.assertCurrent();
  };
  const bindLocation = (location: Parameters<CapturedSourceReader['bindLocation']>[0]) => {
    assertCurrent();
    return authority.bindLocation(location);
  };
  assertCurrent();
  return Object.freeze({
    get handle() {
      assertCurrent();
      return authority.handle;
    },
    assertCurrent,
    candidateDigest(componentId: string) {
      assertCurrent();
      return authority.candidateDigest(componentId);
    },
    bindFacts(facts: ComponentFacts): ComponentFacts {
      assertCurrent();
      if (!facts.sourceClosure && !facts.sourceObservations) return facts;
      const sourceClosure = facts.sourceClosure
        ? profileImportSync('raw-components.bind.closure', () =>
            validateSavedSourceClosure(
              facts.sourceClosure!,
              (closure ??= createCapturedClosureSource(authority, options)),
            ),
          )
        : undefined;
      const proven = new WeakMap<
        Parameters<CapturedSourceReader['bindLocation']>[0],
        ReturnType<CapturedSourceReader['bindLocation']>
      >();
      const bindObservation = (location: Parameters<CapturedSourceReader['bindLocation']>[0]) => {
        const result = bindLocation(location);
        proven.set(result, result);
        return result;
      };
      const reuseObservation = (location: Parameters<CapturedSourceReader['bindLocation']>[0]) => {
        assertCurrent();
        return proven.get(location) ?? bindLocation(location);
      };
      const observations = facts.sourceObservations
        ? profileImportSync('raw-components.bind.locations', () =>
            mapSourceObservationLocations(facts.sourceObservations!, bindObservation),
          )
        : undefined;
      const result = {
        ...facts,
        ...(sourceClosure ? { sourceClosure } : {}),
        ...(observations
          ? {
              sourceObservations: {
                ...observations,
                ...(observations.fieldSemantics
                  ? {
                      fieldSemantics: profileImportSync('raw-components.bind.field-replay', () =>
                        validateSavedFieldReplay(observations.fieldSemantics!, (path) => {
                          assertCurrent();
                          return replay.replayFile(path, SOURCE_UNIT_BYTES);
                        }),
                      ),
                    }
                  : {}),
                ...(observations.inputOutput
                  ? {
                      inputOutput: profileImportSync('raw-components.bind.input-output', () =>
                        validateSavedInputOutput(
                          observations.inputOutput!,
                          reuseObservation,
                          hasBoundComponentDeclaration(observations),
                        ),
                      ),
                    }
                  : {}),
                ...(observations.referenceIndex
                  ? {
                      referenceIndex: profileImportSync('raw-components.bind.references', () =>
                        bindSavedSourceReferences(observations.referenceIndex!, reuseObservation),
                      ),
                    }
                  : {}),
              },
            }
          : {}),
      };
      assertCurrent();
      return result;
    },
    bindCandidates<T extends RawComponentDefinition>(component: T): T {
      assertCurrent();
      hashes ??= createGenerationHashBindings(authority, options);
      const result = profileImportSync(
        'raw-components.bind.candidates',
        () => bindSourceCandidatesWithBindings([component], hashes!, null)[0]!,
      );
      assertCurrent();
      return result;
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        closure?.close();
      } finally {
        try {
          hashes?.close();
        } finally {
          authority.close();
        }
      }
    },
  });
}

export function openManagedRawSourceRead(
  db: DatabaseSync,
  sessionId: string,
  expected?: ExpectedCompletedSource,
  options: ReadOptions = {},
): ManagedRawSourceOpen {
  options.signal?.throwIfAborted();
  const opened = openCapturedSource(db, sessionId, expected, options);
  if (opened.readiness !== 'ready') {
    if (ABSENT_SOURCE_REASONS.has(opened.reason)) return { kind: 'absent', reason: opened.reason };
    if (isTransientOrBug(opened.error)) throw opened.error;
    throw new SourceStoreUnavailableError(sessionId, opened.reason);
  }
  try {
    return { kind: 'managed', source: createRead(opened.authority, options) };
  } catch (error) {
    opened.authority.close();
    throw error;
  }
}
