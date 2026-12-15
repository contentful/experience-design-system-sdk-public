import { jsonEqual } from '../property-contract/json-value.js';
import { contentDigest } from '../property-contract/content-digest.js';
import type {
  ExplorationDetailRecord,
  ExplorationIdentity,
  ExploreScope,
  ExploreScopeResult,
  KnownComponent,
} from './types.js';

export const COMPONENT_JUDGMENT_POLICY = 'component-judgments-v1' as const;
export type ComponentJudgmentOwner = KnownComponent & { componentId: string };
export interface ComponentJudgmentContextV1 {
  agent: string;
  model: string | null;
  rulesDigest: string;
  toolDigest: string;
  contextDigest: string;
  prerequisiteResults: Array<{ resultKey: string; validationDigest: string }>;
}
export interface NativeProducingConversationV1 {
  agent: string;
  id: string;
}
export interface StageProductionReceiptV1 {
  version: 1;
  identity: ExplorationIdentity;
  owner: ComponentJudgmentOwner;
  stage: 'inventory' | 'reconcile' | 'verify' | 'check' | 'questions' | 'cluster' | 'debate' | 'judge';
  role: string;
  workId: string;
  assignmentDigest: string;
  contextDigest: string;
  outputDigest: string;
  producer:
    | {
        kind: 'agent';
        operationId: string;
        submittedOutputDigest: string;
        runnerStage: string;
        workIds: string[];
        conversation: NativeProducingConversationV1;
        attempts: Array<{
          attempt: number;
          ok: boolean;
          conversation?: NativeProducingConversationV1;
          turnId?: string;
        }>;
        preflight: { validatedDraft: string };
      }
    | { kind: 'host'; operationId: string; validatorDigest: string }
    | { kind: 'unknown'; reason: string };
}
export interface StageProductionRecordV1 {
  receipt: StageProductionReceiptV1;
  output: string;
}
export interface ComponentJudgmentParentReportsV1 {
  version: 1;
  identity: ExplorationIdentity;
  projection: 'original-owner-companion-v1';
  reports: Array<{ scope: ExploreScope; originalReportDigest: string }>;
}
export interface ComponentJudgmentMemberV1 {
  version: 1;
  owner: ComponentJudgmentOwner;
  context: ComponentJudgmentContextV1;
  sourceInputDigest: string;
  proposalDigest: string;
  parentReports?: ComponentJudgmentParentReportsV1;
  reports: Array<{ report: ExploreScopeResult; production: StageProductionRecordV1 }>;
  detail: ExplorationDetailRecord;
  productions: StageProductionRecordV1[];
  admissionDigest: string;
}
export interface ComponentJudgmentAggregateV1 {
  version: 1;
  policy: typeof COMPONENT_JUDGMENT_POLICY;
  identity: ExplorationIdentity;
  componentRunId: string;
  scopeDigest: string;
  members: ComponentJudgmentMemberV1[];
  aggregateDigest: string;
}
export interface ComponentJudgmentContextBindingV1 {
  version: 1;
  identity: ExplorationIdentity;
  componentRunId: string;
  scopeDigest: string;
  contexts: Record<string, ComponentJudgmentContextV1>;
}

export function resolveComponentJudgment(detail: ExplorationDetailRecord, owner: ComponentJudgmentOwner) {
  if (detail.componentJudgments) {
    if (detail.judgments || detail.debate) throw new Error('Competing global and component judgments');
    const aggregate = detail.componentJudgments;
    if (aggregate.version !== 1 || aggregate.policy !== COMPONENT_JUDGMENT_POLICY)
      throw new Error('Unsupported component judgment policy');
    const { aggregateDigest, ...unsigned } = aggregate;
    if (contentDigest(unsigned) !== aggregateDigest) throw new Error('Changed component judgment membership');
    const matches = aggregate.members.filter((member) => jsonEqual(member.owner, owner));
    if (matches.length !== 1) throw new Error('Exact original component judgment required');
    const member = matches[0]!;
    const { admissionDigest, ...memberBody } = member;
    if (member.version !== 1 || contentDigest(memberBody) !== admissionDigest)
      throw new Error('Changed original component judgment admission');
    if (!member.detail.judgments || !member.detail.debate)
      throw new Error('Complete original component judgment required');
    return {
      judgments: member.detail.judgments,
      debate: member.detail.debate,
      identity: aggregate.identity,
      inputDigest: member.detail.judgments.inputDigest,
      aggregateDigest,
      admissionDigest: member.admissionDigest,
    };
  }
  if (!detail.judgments || !detail.debate) throw new Error('Complete current settled reasoning required');
  return {
    judgments: detail.judgments,
    debate: detail.debate,
    identity: detail.debate.context.identity,
    inputDigest: detail.judgments.inputDigest,
  };
}
