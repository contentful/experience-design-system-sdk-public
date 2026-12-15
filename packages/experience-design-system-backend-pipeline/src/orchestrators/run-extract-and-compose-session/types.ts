import type { RawComponentDefinition } from '../../steps/extraction/src/types/component.js';
import type { EdgeConflict } from '../../steps/composition/src/helpers/edges/merge-edges.js';
import type { AgentDebugEvent } from '../../agents/types/agent-run.js';
import type { ResolveCompositionServiceResult } from '../../steps/composition/src/types/contract.js';
import type { SourceEvidenceHandle } from '../../persistence/src/session/repositories/db.js';

export type ExtractAndComposeProgress =
  | {
      kind: 'preparation';
      activity?: undefined;
      steps: readonly import('../../profiling/preparation-progress.js').PreparationStepProgress[];
    }
  | { kind: 'extract'; done: number; total: number; componentsSoFar: number; activity?: string }
  | { kind: 'source'; phase: 'validating' | 'capturing' | 'captured' | 'publishing' | 'complete'; activity: string }
  | { kind: 'composition'; phase: 'resolving' | 'cache-hit' | `agent:${string}` | 'done'; activity?: string };

export interface RunExtractAndComposeSessionRequest {
  discoveryHandle?: import('../../import-discovery/types.js').ImportDiscoveryHandle;
  evidenceFilePaths?: readonly string[];
  sourceInventory?: import('../../steps/extraction/index.js').SourceEvidenceInventory;
  signal?: AbortSignal;
  /** Absolute project root. Used as the session's inputPath and for relative file-path storage. */
  projectPath: string;
  /** Absolute path to the session's output directory (typically `<projectPath>/.contentful`). */
  outDir: string;
  /** Source files (absolute paths) to extract from. Caller walks + filters (via `collectFiles`). */
  filePaths?: string[];
  agent?: string;
  agentModel?: string;
  /** `--prompt stage=value` overrides, repeatable, as passed through from CLI/TUI. */
  promptOverrides: string[];
  noCache: boolean;
  /** How aggressively to retry extraction for unresolved Svelte Props types. Defaults to 'auto'. */
  resolveUnreachable?: 'auto' | 'always' | 'never';
  compositionRefresh?: boolean;
  bedrock?: boolean;
  /** Fires when a structured progress event occurs. */
  onProgress?: (event: ExtractAndComposeProgress) => void;
  /** Fires exactly once with the newly-minted sessionId, as early as possible — before any heavy work. Awaited. */
  onSessionCreated?: (sessionId: string) => void | Promise<void>;
  /**
   * Fires exactly once, right after the extracted components are first saved to the session, so reading them from the
   * pipeline database now returns them. Awaited. Start anything that reads the components from here: at
   * `onSessionCreated` they are not saved yet, and a reader finds an empty session.
   */
  onComponentsStored?: (sessionId: string) => void | Promise<void>;
  /** Optional debug event sink; callers own how/where events get logged. */
  onDebugEvent?: AgentDebugEvent;
  /** Optional filter-exclusion sink; callers own how/where exclusions get logged. */
  onExclusion?: (exclusion: Record<string, unknown>) => void;
}

export interface RunExtractAndComposeSessionResponse extends Pick<
  ResolveCompositionServiceResult,
  'sourceCallSiteEvidence' | 'sourceCallSiteRejections' | 'sourceCallSiteCoverage'
> {
  /** Pipeline session id. Downstream commands (select, generate, apply) read the session by this id. */
  sessionId: string;
  /** Which path composition resolution took. Carried into the handoff to v1's scope gate. */
  compositionPhase: 'done' | 'cache-hit';
  /** Final composition-enriched components. Same shape stored to the DB. */
  components: RawComponentDefinition[];
  /** Union of extraction warnings and quality-filter warnings. */
  warnings: string[];
  /** Composition edge conflicts, if any. */
  conflicts: EdgeConflict[];
  /** Deterministic composition warnings and edge conflicts. */
  compositionWarnings: string[];
  scannedFileCount: number;
  sourceEvidenceHandle: SourceEvidenceHandle;
}
