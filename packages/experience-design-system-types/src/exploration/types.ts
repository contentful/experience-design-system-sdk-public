import type { COMPONENT_IMPORTABILITY_POLICY, EXPLORE_SCOPES } from './constants.js';
import type { FinitePrimitiveValue } from '../cdf/finite-values.js';
import type { JsonValue } from '../property-contract/json-value.js';
import type { ComponentJudgmentAggregateV1 } from './component-judgments.js';
export * from './component-judgments.js';
export type ExploreScope = (typeof EXPLORE_SCOPES)[number];
export type DiffScope = 'component' | 'prop' | 'slot';
export type SourceCompleteness = 'complete-within-declared-bound' | 'partial' | 'unavailable';
export interface ExplorationIdentity {
  sessionId: string;
  runId: string;
  envelopeId: string;
  digest: string;
}
export interface KnownComponent {
  name: string;
  source: string;
  componentId?: string;
}
export interface VerifyEvidence {
  source: string;
  line: string;
  quote: string;
}
export interface SlotRestriction {
  kind: 'declared' | 'enforced';
  applicable: boolean;
  evidence: VerifyEvidence[];
  supported?: boolean;
}
export interface ExploreSlotEvidence {
  sourceInput?: import('../source-input-association.js').SourceInputAssociation;
  name: string;
  isRealSlot: boolean;
  allowedComponents?: string[];
  evidence?: string[];
  required?: boolean;
  reasoning?: string;
  restriction?: SlotRestriction;
}
export interface ExplorePropReport {
  name: string;
  representationSelection?: import('../property-contract/representation-selection.js').RepresentationSelection;
  nullHandling?: import('../property-contract/null-handling.js').NullHandlingJudgment[];
  definition?: import('../cdf/types.js').CDFPropertyDefinition;
  category?: 'content' | 'design' | 'state' | 'unattached';
  type?: string;
  values?: FinitePrimitiveValue[];
  observedValues?: JsonValue[];
  tokenKind?: string;
  tokenPaths?: string[];
  required?: boolean;
  default?: unknown;
  description?: string;
  reasoning?: string;
  representationProposal?: import('../property-contract/representation-proposal.js').RepresentationProposalDraft;
  questionRequests?: TargetedQuestionRequest[];
  unionAuthoring?: import('../property-contract/union-authoring.js').UnionAuthoringJudgment[];
}
export interface ComponentImportability {
  policy: typeof COMPONENT_IMPORTABILITY_POLICY;
  sourceDigest: string;
  status: 'included' | 'excluded' | 'unresolved';
  reason: string;
  evidence: VerifyEvidence[];
  unresolvedRequirements: string[];
}
export interface ExploreComponentReport extends KnownComponent {
  importability?: ComponentImportability;
  included?: boolean;
  inclusionReasoning?: string;
  modelingNotes?: string[];
  questionRequests?: TargetedQuestionRequest[];
  props?: ExplorePropReport[];
  slots?: ExploreSlotEvidence[];
}
export interface ExploreCompanion {
  agentRole: ExploreScope;
  components: ExploreComponentReport[];
  rawTokenReferences?: Array<{ tokenPath: string; file: string; line: number; property: string }>;
}
export interface AgentAttemptTimings {
  preparationMs: number;
  capacityWaitMs: number;
  agentExecutionMs: number;
  validationMs: number;
  finalizationMs: number;
}
export interface AgentCallAttempt {
  attempt: number;
  ok: boolean;
  error?: string;
  stage?: string;
  operationId?: string;
  component?: string;
  source?: string;
  workIds?: readonly string[];
  scope?: ExploreScope;
  identity?: ExplorationIdentity;
  startedAt?: string;
  durationMs?: number;
  timings?: AgentAttemptTimings;
}
export interface ExploreAttempt extends AgentCallAttempt {
  scope: ExploreScope;
}
export interface ExploreReportCoverage {
  requested: KnownComponent[];
  answered: KnownComponent[];
  excluded: KnownComponent[];
  complete: true;
}
export interface ExploreScopeResult {
  coverage?: ExploreReportCoverage;
  scope: ExploreScope;
  report: string;
  companion: ExploreCompanion;
  attempts: ExploreAttempt[];
}
export type ExploreStageResult =
  | { ok: true; scopes: ExploreScopeResult[] }
  | { ok: false; scope: ExploreScope; attempts: ExploreAttempt[]; error: string; scopes?: ExploreScopeResult[] };
export interface ExploreSourceRef {
  compilerContexts?: import('../shared-source.js').SharedSourceCompilerContext[];
  component: string;
  sourcePath: string;
  content: string | null;
  sourceEvidence?: {
    captureId: string;
    captureDigest: string;
    textHash: string | null;
    coverage: SourceCompleteness;
    extractionByteBinding: 'verified-same' | 'changed' | 'unverified';
    lineRanges: Array<{ startLine: number; endLine: number }>;
    compilerContextId?: string;
  };
  siblingFiles?: Array<{ path: string; content: string; sourceEvidence?: ExploreSourceRef['sourceEvidence'] }>;
}
export interface BoundSourceFile {
  fileId: string;
  compilerContextId?: string;
  path: string;
  textHash: string | null;
  ranges: Array<{ startLine: number; endLine: number; text: string }>;
  coverage: SourceCompleteness;
  roles?: string[];
  componentRefs?: import('../shared-source.js').SharedSourceFile['componentRefs'];
}
export interface ExplorationSourceInput {
  inventory?: unknown;
  omittedInventory?: number;
  projectionBounds?: { maxBytes: number; usedBytes: number };
  components?: import('../shared-source.js').SharedSource['components'];
  compilerContexts?: import('../shared-source.js').SharedSourceCompilerContext[];
  omittedCompilerContexts?: number;
  omittedComponents?: number;
  omittedRanges?: number;
  captureId: string;
  captureDigest: string;
  envelopeId: string;
  envelopeDigest: string;
  coverage: SourceCompleteness;
  promptCoverage: SourceCompleteness;
  extractionByteBinding: 'verified-same' | 'changed' | 'unverified';
  files: BoundSourceFile[];
  omittedFiles: number;
  omittedDiagnostics?: number;
  omittedObservations?: number;
  diagnostics: unknown[];
  observations: NonNullable<import('../shared-source.js').SharedSource['observations']>;
}
export interface ExplorationDisagreement {
  id: string;
  component: string;
  source: string;
  scope: DiffScope;
  member?: string;
  field: string;
  path: string;
  valuesByScope: Partial<Record<ExploreScope, unknown>>;
  reasonsByScope: Partial<Record<ExploreScope, string>>;
  existenceDispute?: boolean;
}
export interface ExplorationSingleVoter {
  id: string;
  component: string;
  source: string;
  scope: DiffScope;
  member?: string;
  field: string;
  path: string;
  provider: ExploreScope;
  value: unknown;
  reason?: string;
}
export interface ExplorationConsensusField {
  path: string;
  value: unknown;
  coverage: number;
  providers: ExploreScope[];
}
export interface ExplorationDiff {
  consensus: ExplorationConsensusField[];
  disagreements: ExplorationDisagreement[];
  singleVoters: ExplorationSingleVoter[];
  warnings: string[];
  scopesRead: number;
  componentsSeen: number;
}
export interface DerivedSelection {
  componentKey: string;
  componentId?: string;
  name: string;
  source: string;
  decision?: 'accepted' | 'rejected';
  reason: string;
  votes: { accepted: number; rejected: number };
  dissent: Array<{ scope: string; included: boolean; reason: string }>;
  disputed: boolean;
}
export type AcceptedSlotState = 'false' | 'unresolved' | 'open' | 'finite';
export interface DerivedSlot {
  name: string;
  allowedComponents: string[];
  state?: AcceptedSlotState;
  required?: boolean;
  evidence?: VerifyEvidence[];
}
export interface DerivedComponentSlots extends KnownComponent {
  slots: DerivedSlot[];
}
export interface SlotDecision extends KnownComponent {
  sourceInput?: import('../source-input-association.js').SourceInputAssociation;
  slot: string;
  state: AcceptedSlotState;
  allowedComponents: string[];
  required?: boolean;
  evidence: VerifyEvidence[];
  coverage: number;
  realVotes: number;
  description?: string;
  provenance?: 'source-consensus' | 'human';
  disputes?: SlotDispute[];
}
export interface SlotDispute {
  component: string;
  source: string;
  slot: string;
  field: 'isRealSlot' | 'allowedComponents';
  disputeId: string;
  valuesByScope: Record<string, unknown>;
  reasonsByScope: Record<string, string | undefined>;
}
export interface DerivedSlots {
  components: DerivedComponentSlots[];
  disputes: SlotDispute[];
  decisions: SlotDecision[];
}
export type HypothesisTier = 'factual' | 'interpretive';
export interface TierHypothesis {
  disagreementIds: string[];
  hypothesis: string;
  tier: HypothesisTier;
  tierReason: string;
  questionRequests?: TargetedQuestionRequest[];
  gatedOn?: 'category';
}
export type TierStageResult =
  | { ok: true; hypotheses: TierHypothesis[]; attempts: AgentCallAttempt[] }
  | { ok: false; error: string; attempts: AgentCallAttempt[] };
export type VerifyOutcome = 'confirmed' | 'resolved' | 'conflicting';
export type VerifyItemKind = 'factual' | 'single-voter';
export interface VerifyClaim {
  id: string;
  path: string;
  scope: DiffScope;
  member?: string;
  field: string;
  valuesByScope: Partial<Record<ExploreScope, unknown>>;
}
export interface VerifyItem {
  itemId: string;
  kind: VerifyItemKind;
  hypothesis?: string;
  gatedOn?: 'category';
  claims: VerifyClaim[];
}
export interface VerifyCallSite {
  sourcePath: string;
  startLine: number;
  endLine: number;
  child: string;
  excerpt: string;
}
export interface VerifyComponentWork {
  component: string;
  source: string;
  sourceRef?: ExploreSourceRef;
  callSites: VerifyCallSite[];
  evidenceLimits?: string[];
  items: VerifyItem[];
}
export interface VerifyResolution {
  path: string;
  value: unknown;
}
export interface VerifiedItem {
  itemId: string;
  component: string;
  source: string;
  outcome: VerifyOutcome;
  resolved?: VerifyResolution[];
  evidence: VerifyEvidence[];
  reason: string;
  downgraded?: boolean;
}
export interface VerifyAttempt extends AgentCallAttempt {
  component: string;
}
export type VerifyStageResult =
  | { ok: true; items: VerifiedItem[]; attempts: VerifyAttempt[] }
  | { ok: false; component: string; error: string; attempts: VerifyAttempt[] };
export type CheckVerdict = 'supports' | 'does-not-support' | 'unclear';
export interface EvidenceCheck {
  checkId: string;
  itemId: string;
  component: string;
  source: string;
  verdict: CheckVerdict;
  reason: string;
}
export type CheckStageResult =
  | { ok: true; items: VerifiedItem[]; checks: EvidenceCheck[]; attempts: VerifyAttempt[] }
  | { ok: false; component: string; error: string; attempts: VerifyAttempt[] };
export type RendererReferenceInput =
  | { kind: 'url'; url?: string }
  | { kind: 'path'; path: string }
  | { kind: 'text'; text: string; origin: string };
export interface RendererReference {
  origin: string;
  digest: string;
  retrievedAt: string;
  bytes: number;
  coverage: 'complete-within-declared-bound' | 'unavailable';
  attempts?: number;
  reason?: string;
  text: string;
}
export interface PreGateSlotClaim {
  claimId: string;
  path: string;
  disposition: 'pending' | 'protected' | 'unassigned';
  authority: 'voting' | 'source-checked' | 'source' | 'human' | 'unassigned';
}
export interface PreGateSlotReasoning {
  policy: 'pre-gate-slots-v1';
  identity: ExplorationIdentity;
  decisions: SlotDecision[];
  originalDiff: ExplorationDiff;
  claims: PreGateSlotClaim[];
}
export interface ExplorationDetailRecord {
  componentJudgments?: ComponentJudgmentAggregateV1;
  slotReasoning?: PreGateSlotReasoning;
  judgments?: ExplorationJudgmentRecord;
  debate?: ExplorationDebateRecord;
  targetedQuestionRequests?: TargetedQuestion[];
  targetedQuestions?: TargetedQuestionAnswer[];
  diff: ExplorationDiff;
  hypotheses: TierHypothesis[];
  verified: VerifiedItem[];
  checks: EvidenceCheck[];
  recordOnly: true;
}

export type TargetedQuestionKind = 'text-authorability' | 'application-state-dependence' | 'open-domain-authorability';
export interface TargetedQuestionRequest {
  kind: TargetedQuestionKind;
  reason: string;
  conditions: string[];
}
export interface TargetedQuestionSubject extends KnownComponent {
  componentId: string;
  inputName?: string;
}
export interface TargetedQuestion extends TargetedQuestionRequest {
  questionId: string;
  subject: TargetedQuestionSubject;
  identity: ExplorationIdentity;
  claimIds: string[];
  evidenceSources: string[];
}
export interface TargetedQuestionAnswer {
  questionId: string;
  subject: TargetedQuestionSubject;
  identity: ExplorationIdentity;
  kind: TargetedQuestionKind;
  answer: 'yes' | 'no' | 'unknown';
  reason: string;
  evidence: VerifyEvidence[];
  coverage: SourceCompleteness;
  conditions: string[];
  unresolvedRequirements: string[];
  authority: 'judgment';
}
export interface TargetedQuestionWork extends KnownComponent {
  componentId: string;
  questions: TargetedQuestion[];
}
export type TargetedQuestionStageResult =
  | { ok: true; answers: TargetedQuestionAnswer[]; attempts: VerifyAttempt[] }
  | { ok: false; component: string; error: string; attempts: VerifyAttempt[] };

export interface DebateSubject {
  subjectId: string;
  kind: 'claim' | 'question';
  subject: TargetedQuestionSubject;
  conditions: string[];
  status: 'pending' | 'settled';
  claim?: ExplorationDisagreement | ExplorationSingleVoter;
  question?: TargetedQuestion;
  settledBy?: VerifiedItem;
}
export interface DebateHypothesis {
  hypothesisId: string;
  origin: 'tier' | 'single-reporter' | 'question';
  hypothesis: string;
  original?: TierHypothesis;
  subjects: DebateSubject[];
}
export interface DebateContext {
  factSettlement?: 'local-source-facts-v1';
  slotReasoning?: PreGateSlotReasoning;
  identity: ExplorationIdentity;
  owners: TargetedQuestionSubject[];
  diff: ExplorationDiff;
  hypotheses: TierHypothesis[];
  verified: VerifiedItem[];
  checks: EvidenceCheck[];
  targetedQuestionRequests: TargetedQuestion[];
  targetedQuestions: TargetedQuestionAnswer[];
  inventory: DebateHypothesis[];
}
export interface DebateDependency {
  fromSubjectId: string;
  toSubjectId: string;
  reason: string;
  conditions: string[];
  evidence: VerifyEvidence[];
}
export interface HypothesisCluster {
  clusterId: string;
  hypothesisIds: string[];
  reason: string;
  conditions: string[];
  evidence: VerifyEvidence[];
  dependencies: DebateDependency[];
}
export interface DebateWork {
  identity: ExplorationIdentity;
  workId: string;
  clusterId: string;
  clusterDigest: string;
  hypothesisIds: string[];
  subjectIds: string[];
  index: number;
  count: number;
  relatedWorkIds: string[];
  remainingSubjectIds: string[];
}
export type AdversarialRole = 'for' | 'against';
export interface DebateArgument {
  argumentId: string;
  subjectId: string;
  hypothesisId: string;
  stance: 'maintain' | 'concede' | 'uncertain';
  reason: string;
  evidence: VerifyEvidence[];
  coverage: SourceCompleteness;
  conditions: string[];
  unresolvedRequirements: string[];
  dependencies: string[];
  opponentArgumentIds: string[];
}
export interface DebateRound {
  identity: ExplorationIdentity;
  clusterId: string;
  workId: string;
  round: 1 | 2;
  role: AdversarialRole;
  arguments: DebateArgument[];
}
export interface DebateOutcome {
  subjectId: string;
  hypothesisId: string;
  clusterId: string;
  workId: string;
  disposition: 'for-conceded' | 'against-conceded' | 'inconclusive' | 'incomplete-premises';
  argumentIds: string[];
  authority: 'provisional-judgment';
}
export interface ExplorationDebateRecord {
  evidenceRouting?: 'captured-premises-v1';
  deferredWork?: DeferredDebateWork[];
  context: DebateContext;
  clusters: HypothesisCluster[];
  work: DebateWork[];
  rounds: DebateRound[];
  outcomes: DebateOutcome[];
  coverage: { complete: true; subjectIds: string[]; settledSubjectIds: string[] };
}
export interface DeferredDebateWork {
  workId: string;
  subjectIds: string[];
  unresolvedRequirements: string[];
}
export type ClusterStageResult =
  | { ok: true; clusters: HypothesisCluster[]; attempts: AgentCallAttempt[] }
  | { ok: false; error: string; attempts: AgentCallAttempt[] };
export type DebateStageResult =
  | { ok: true; debate: ExplorationDebateRecord; attempts: AgentCallAttempt[] }
  | { ok: false; error: string; attempts: AgentCallAttempt[] };

export interface JudgeCandidate {
  candidateId: string;
  value: import('../property-contract/json-value.js').JsonValue;
  origins: Array<{ scope: ExploreScope; path: string }>;
}
export interface JudgeField {
  subjectId: string;
  subject: TargetedQuestionSubject;
  scope: DiffScope;
  field: string;
  path: string;
  clusterId: string;
  hypothesisIds: string[];
  conditions: string[];
  candidates: JudgeCandidate[];
}
export interface JudgeDetermination {
  determinationId: string;
  subjectId: string;
  path: string;
  value: import('../property-contract/json-value.js').JsonValue;
  candidateId?: string;
  status: 'consensus' | 'adjudicated' | 'judged';
  reason: string;
  evidence: VerifyEvidence[];
  coverage: SourceCompleteness;
  confidence: 'low' | 'medium' | 'high';
  conditions: string[];
  unresolvedRequirements: string[];
  argumentIds: string[];
  dependencies: Array<{ subjectId: string; state: 'settled' | 'assumed'; determinationId?: string; reason: string }>;
  origin: 'reports' | 'checked' | 'judge' | 'editorial' | 'source-physical';
  sourcePhysicalProvenance?: { policy: 'source-physical-common-html-v1'; proofId: string };
  descriptionProvenance?: { kind: 'source'; evidence: VerifyEvidence[] } | { kind: 'report'; scope: ExploreScope };
}
export interface JudgeWork {
  kind?: 'assembly';
  identity: ExplorationIdentity;
  inputDigest: string;
  workId: string;
  clusterId: string;
  subjectIds: string[];
  index: number;
  count: number;
}
export interface JudgeSchedulingContext {
  version: 'ready-context-v1';
  planId: string;
  dependencyFingerprint: string;
  jobId: string;
  staticContextId: string;
  contextId: string;
  prerequisiteJobIds: string[];
  ancestorJobIds: string[];
  premiseSubjectIds: string[];
  premiseAdmissions: Array<{ subjectId: string; admissionId: string }>;
  prior: Array<{ subjectId: string; determinationId: string }>;
}
export interface JudgePage {
  schedulingContext?: JudgeSchedulingContext;
  assembly?: 'host-validated' | 'agent-repaired';
  work: JudgeWork;
  determinations: JudgeDetermination[];
  modelingRepairs?: JudgeModelingRepair[];
}
export interface JudgeModelingRepair {
  componentId: string;
  call: import('../property-contract/decision-protocol.js').ClassificationToolCall;
}
export interface JudgeSourceContext {
  assemblyPolicy?: 'host-preflight-v1';
  descriptionPolicy?: 'captured-source-priority-v1';
  acceptedSlots: SlotDecision[];
  requiredInputs: Array<{ componentId: string; inputName: string; required: boolean }>;
  sourcePhysical?: { policy: 'source-physical-common-html-v1'; proofs: SourcePhysicalProofV1[] };
}
export interface SourcePhysicalProofV1 {
  proofId: string;
  subjectId: string;
  path: string;
  owner: import('./component-judgments.js').ComponentJudgmentOwner;
  inputName: string;
  identity: ExplorationIdentity;
  sourceInputDigest: string;
  ownerContextDigest: string;
  inventoryBindings: Array<{
    scope: 'full-inventory-1' | 'full-inventory-2';
    reportDigest: string;
    productionDigest: string;
  }>;
  capturedProofDigest: string;
  modelDigest: string;
  representationContextDigest: string;
  dependencyDigest: string;
  recipePolicy: 'source-bound-common-html-v1';
  recipeId: string;
  recipeDigest: string;
  planId: string;
  planDigest: string;
  candidateSetHash: string;
  selection: import('../property-contract/representation-selection.js').RepresentationSelection;
  ordinaryPrerequisites: Array<{ subjectId: string; path: string; determinationDigest: string }>;
}
export interface ExplorationJudgmentRecord {
  scheduling?: 'dependency-waves-v1' | 'ready-jobs-v1' | 'ready-clusters-v1';
  sourceContext: JudgeSourceContext;
  policy: typeof import('./constants.js').FRESH_JUDGE_POLICY;
  inputDigest: string;
  fields: JudgeField[];
  settled: JudgeDetermination[];
  work: JudgeWork[];
  pages: JudgePage[];
  determinations: JudgeDetermination[];
  premiseSubjectIds: string[];
  coverage: { complete: true; subjectIds: string[] };
}
