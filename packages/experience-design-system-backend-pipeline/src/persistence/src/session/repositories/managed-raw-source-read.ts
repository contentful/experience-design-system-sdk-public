import { profileImportSync } from '../../../../profiling/import-profile.js';
import type { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { countPreparation } from '../../../../profiling/preparation-counters.js';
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

export interface ManagedRawSourceRead {
  readonly handle: Readonly<CapturedSourceHandle>;
  assertCurrent(): void;
  candidateDigest(componentId: string): string | undefined;
  bindFacts(facts: ComponentFacts): ComponentFacts;
  bindCandidates<T extends RawComponentDefinition>(component: T): T;
  close(): void;
}
export type ManagedRawSourceOpen =
  | { kind: 'managed'; source: ManagedRawSourceRead }
  | { kind: 'native-required' }
  | { kind: 'unavailable'; reason: string };

function isNativePayload(db: DatabaseSync, sessionId: string, expected?: ExpectedCompletedSource): boolean {
  const step = expected
    ? db
        .prepare("SELECT id FROM steps WHERE id=? AND session_id=? AND command='analyze extract' AND status='complete'")
        .get(expected.extractionStepId, sessionId)
    : db
        .prepare(
          "SELECT id,status FROM steps WHERE session_id=? AND command='analyze extract' ORDER BY id DESC LIMIT 1",
        )
        .get(sessionId);
  if (!step || (!expected && step.status !== 'complete')) return false;
  const row = db
    .prepare(
      `
    SELECT envelope_id,digest,CASE WHEN json_valid(payload_json) THEN
      json_type(payload_json,'$.format') IS NULL
      AND json_extract(payload_json,'$.schemaVersion')=1
      AND json_type(payload_json,'$.capture')='object'
      AND json_type(payload_json,'$.capture.files')='array'
      AND json_type(payload_json,'$.observations')='object'
      AND json_type(payload_json,'$.observations.accepted')='array'
      AND json_type(payload_json,'$.observations.rejected')='array'
      AND json_extract(payload_json,'$.sessionId')=session_id
      AND json_extract(payload_json,'$.extractionStepId')=step_id
      AND json_extract(payload_json,'$.envelopeId')=envelope_id
      AND json_extract(payload_json,'$.digest')=digest
    ELSE 0 END AS native
    FROM session_source_envelopes WHERE session_id=? AND step_id=?
  `,
    )
    .get(sessionId, step.id);
  return (
    !!row &&
    row.native === 1 &&
    (!expected || (row.envelope_id === expected.envelopeId && row.digest === expected.digest))
  );
}

function createRead(
  authority: CapturedSourceReader,
  options: ReadOptions,
  ownership: 'owned' | 'borrowed' = 'owned',
): ManagedRawSourceRead {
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
                          { readiness: 'ready', bindLocation: reuseObservation },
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
          if (ownership === 'owned') authority.close();
        }
      }
    },
  });
}

const borrowedSource = new AsyncLocalStorage<{ db: DatabaseSync; source: ManagedRawSourceRead }>();

export function withManagedRawSourceRead<T>(
  db: DatabaseSync,
  authority: CapturedSourceReader,
  options: ReadOptions,
  read: () => T,
): T {
  const current = borrowedSource.getStore();
  if (current?.db === db && current.source.handle.envelopeId === authority.handle.envelopeId) return read();
  const owned = createRead(authority, options, 'borrowed');
  const borrowed: ManagedRawSourceRead = {
    get handle() {
      return owned.handle;
    },
    assertCurrent: owned.assertCurrent,
    candidateDigest: owned.candidateDigest,
    bindFacts: owned.bindFacts,
    bindCandidates: owned.bindCandidates,
    close() {},
  };
  try {
    return borrowedSource.run({ db, source: borrowed }, read);
  } finally {
    owned.close();
  }
}

export function openManagedRawSourceRead(
  db: DatabaseSync,
  sessionId: string,
  expected?: ExpectedCompletedSource,
  options: ReadOptions = {},
): ManagedRawSourceOpen {
  options.signal?.throwIfAborted();
  const borrowed = borrowedSource.getStore();
  if (
    borrowed?.db === db &&
    borrowed.source.handle.sessionId === sessionId &&
    (!expected ||
      (expected.envelopeId === borrowed.source.handle.envelopeId &&
        expected.digest === borrowed.source.handle.digest &&
        expected.extractionStepId === borrowed.source.handle.extractionStepId))
  ) {
    borrowed.source.assertCurrent();
    countPreparation('sourceReuses');
    return { kind: 'managed', source: borrowed.source };
  }
  const opened = openCapturedSource(db, sessionId, expected, options);
  if (opened.readiness !== 'ready') {
    if (
      opened.reason === 'legacy-source-envelope-requires-admitted-expansion' &&
      isNativePayload(db, sessionId, expected)
    )
      return { kind: 'native-required' };
    return { kind: 'unavailable', reason: opened.reason };
  }
  try {
    return { kind: 'managed', source: createRead(opened.authority, options) };
  } catch (error) {
    opened.authority.close();
    throw error;
  }
}
