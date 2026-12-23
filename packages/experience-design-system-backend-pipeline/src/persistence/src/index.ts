// --- File collection (source-tree walker) ---
export { collectFiles } from './helpers/collect-files/index.js';
export type {
  CollectFilesOptions,
  CollectFilesOutcome,
  CollectFilesResult,
  CollectFilesFailure,
  FileCounts,
} from './types/collect-files-result.js';

// --- Runs ledger (runs.json) ---
export {
  appendRun,
  listRuns,
  getRun,
  updateRun,
  buildSourceFingerprint,
  detectSaveConflict,
  buildTimestampedSubdir,
  sha256Hex,
  generateUlid,
  RUNS_FILE_VERSION,
  READABLE_VERSIONS,
} from './runs/index.js';
export type {
  RunRecord,
  RunsFile,
  AppendInput,
  ListOptions,
  RunRecordV1,
  RunRecordV2,
  RunsFileV1,
  RunsFileV2,
  SourceFingerprint,
  SourceFileEntry,
  RawComponentsDb,
} from './runs/index.js';

// --- Review-session (per-session on-disk review state files) ---
export {
  getRefineArtifactsRoot,
  getRefineSessionPaths,
  saveReviewState,
  appendReviewEvent,
  ensureRefineSession,
  loadReviewInput,
  createReviewSessionSummary,
  createReviewSessionDetail,
  countValidationIssues,
} from './review-session/index.js';
export type {
  LoadReviewInputOptions,
  PreviewAnnotation,
  ReviewComponentStatus,
  ReviewComponentRecord,
  ReviewComponentDetail,
  ReviewComponentSummary,
  ReviewSessionSnapshot,
  ReviewSessionDetail,
  ReviewSessionSummary,
  ReviewEvent,
  ReviewSessionPaths,
} from './review-session/index.js';

export { generateSessionId } from './session/index.js';

// --- DB infra + schema + migrations ---
export { openPipelineDb, getPipelineDbPath } from './session/repositories/db.js';
export { runMigrationIfNeeded } from './session/repositories/migration.js';
export {
  configRoot,
  configFilePath,
  runsFilePath,
  debugSessionsDir,
  oldConfigDir,
  readSettings,
  writeSettings,
  updateSettings,
} from './session/helpers/config-root.js';
export type { Settings } from './session/helpers/config-root.js';
export { resolveExtractSessionId } from './session/services/resolve-session-id.js';

// --- Credentials store (per-user config.json settings) ---
export {
  readExperiencesCredentials,
  writeExperiencesCredentials,
  experiencesCredentialsPath,
  toApiHost,
  toConfiguredHost,
  DEFAULT_CONFIGURED_HOST,
} from './credentials/index.js';
export type { ExperiencesCredentials } from './credentials/index.js';

// --- Session + step state ---
export { getOrCreateSession, createStep, updateStep, findLatestSessionForCommand } from './session/repositories/db.js';
export type { CommandName, MatchHints } from './session/repositories/db.js';

// --- Raw component storage ---
export {
  capturedSourceTypeGraphFiles,
  loadPropSourceGraph,
  type SourceTypeGraphFiles,
} from './session/repositories/source-type-graphs.js';
export {
  storeRawComponents,
  loadRawComponents,
  loadComponentSourceRef,
  loadComponentKeys,
  loadComponentSourceRefs,
  renameEmptySlots,
} from './session/repositories/db.js';
export type { ComponentKey, RawComponentWithId } from './session/repositories/db.js';
export { replaceRemoteEntities } from './session/repositories/remote-entities.js';
export { agentCallRecorder } from './session/repositories/agent-calls.js';
export { openAgentReplyStore, type AgentReplyStoreLocation } from './agent-replies/agent-reply-store.js';
export { sessionSlotTargetNames } from './session/repositories/component-links.js';
export {
  loadUnresolvedSlotChildren,
  withUnresolvedSlotChildren,
  type UnresolvedSlotChild,
} from './session/repositories/component-signals.js';

// --- CDF component storage ---
export { storeCDFComponents, loadCDFComponents, loadScopeComponents } from './session/repositories/db.js';
export type { ScopeComponentRow } from './session/repositories/db.js';

// --- DTCG token storage (read side) ---
export { loadDTCGTokens, loadRawTokenNamePathRows } from './session/repositories/db.js';

// --- Review metadata (DB) ---
export {
  loadComponentReviewMetadata,
  loadComponentRationale,
  applyToolCalls,
  applyScopeDecisions,
} from './session/repositories/db.js';
export type {
  ComponentReviewMetadata,
  ComponentRationale,
  ApplyToolCallsResult,
  ApplyToolCallsOptions,
} from './session/repositories/db.js';

// --- Resume seeds ---
export {
  seedCDFFromPriorSession,
  seedCDFFromPreviewResponse,
  seedDefaultsFromChangedItems,
  backfillUnclassifiedProps,
} from './session/repositories/db.js';

export { copyTokensFromCache } from './session/repositories/db.js';

// --- Source excerpt helpers (bounded source windows for prompt building) ---
export { escapeForRegExp, excerptAroundNames } from './session/helpers/source-excerpt.js';

// --- Slot cycles + slot refs validation ---
export {
  storeSlotCycles,
  loadSlotCycles,
  clearSlotCycles,
  filterUnknownSlotAllowedComponents,
} from './session/repositories/db.js';
export type { StoredSlotCycle, UnknownSlotAllowedComponent } from './session/repositories/db.js';

// --- Token writers (services wrapping repositories) ---
export { storeDtcgTokens } from './session/services/tokens/store-dtcg-tokens.js';
export { applyTokenToolCalls } from './session/services/tokens/apply-tool-calls.js';
export { replaceRawTokenNamePaths } from './session/services/tokens/replace-raw-token-name-paths.js';
export { replaceRawPropTokenPaths } from './session/services/tokens/replace-raw-prop-token-paths.js';

// --- Pure helpers consumed by writers ---
export { deriveComponentId } from './session/helpers/components/derive-component-id.js';
export { buildDtcgGroups } from './session/helpers/tokens/build-dtcg-groups.js';
export { buildDtcgTokens } from './session/helpers/tokens/build-dtcg-tokens.js';
