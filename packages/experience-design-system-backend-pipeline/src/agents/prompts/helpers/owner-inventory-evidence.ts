import { contentDigest } from '@contentful/experience-design-system-types';
import type { RawComponentDefinition } from '../../../steps/extraction/src/types/component.js';
import type { ComponentEvidenceEntry } from './build-component-evidence.js';

export const OWNER_INVENTORY_EVIDENCE_POLICY = 'selected-owner-evidence-v1';
export const OWNER_EVIDENCE_CHANNELS = [
  'purpose',
  'declarations',
  'inputs',
  'outputUse',
  'composition',
  'dependencies',
  'slots',
  'coverage',
] as const;
export interface OwnerInventoryEvidence {
  policy: typeof OWNER_INVENTORY_EVIDENCE_POLICY;
  owner: { name: string; source: string; componentId: string | null };
  sourceDigest: string | null;
  coverage: { observations: string | null; closure: string | null; binding: string | null };
  channels: Array<{
    channel: (typeof OWNER_EVIDENCE_CHANNELS)[number];
    status: 'captured' | 'partial' | 'unavailable';
    reads: Array<{ operation: 'read' | 'catalog' | 'list'; pointer: string }>;
    note: string;
  }>;
  digest: string;
}

export function buildOwnerInventoryEvidence(
  component: RawComponentDefinition & { component_id?: string; componentId?: string },
  evidence: ComponentEvidenceEntry,
  ordinal: number,
  sourceKey: 'sourceInput' | 'sharedSource' | 'source',
  sourceDigest: string | null,
): OwnerInventoryEvidence {
  const base = `/components/${ordinal}`;
  const facts = `/componentEvidence/${ordinal}/facts`;
  const available = evidence.status === 'available';
  const observations = evidence.facts?.sourceObservations;
  const has = (value: unknown): 'captured' | 'partial' | 'unavailable' =>
    available && value !== undefined && value !== null
      ? observations?.coverage === 'complete-within-declared-bound'
        ? 'captured'
        : 'partial'
      : 'unavailable';
  const read = (pointer: string) => ({ operation: 'read' as const, pointer });
  const draft: Omit<OwnerInventoryEvidence, 'digest'> = {
    policy: OWNER_INVENTORY_EVIDENCE_POLICY,
    owner: {
      name: component.name,
      source: component.source,
      componentId: component.component_id ?? component.componentId ?? null,
    },
    sourceDigest,
    coverage: {
      observations: observations?.coverage ?? null,
      closure: evidence.facts?.sourceClosure?.status ?? null,
      binding: evidence.facts?.sourceClosure?.binding ?? null,
    },
    channels: [
      {
        channel: 'purpose',
        status: has(observations),
        reads: [{ operation: 'catalog', pointer: `${base}/definitions` }, read(`${facts}/sourceObservations`)],
        note: 'Inspect the complete owner implementation and returned output; names and frameworks do not establish purpose.',
      },
      {
        channel: 'declarations',
        status: has(observations?.referenceIndex),
        reads: [
          read(`${facts}/sourceObservations/referenceIndex`),
          read(`${base}/sourceCandidates`),
          read(`${base}/sourceCandidateSources`),
        ],
        note: 'Use exact bound declarations and original source names; source candidates retain inherited inputs and type graphs.',
      },
      {
        channel: 'inputs',
        status: has(component.sourceCandidates),
        reads: [read(`${base}/sourceCandidates`), read(`${base}/props`)],
        note: 'Inspect the complete source input index, not just the curated editor projection; do not lose unprojected or nested inputs.',
      },
      {
        channel: 'outputUse',
        status: has(observations?.inputOutput),
        reads: [read(`${facts}/sourceObservations/inputOutput`), read(`${facts}/sourceObservations/fieldSemantics`)],
        note: 'Forwarding establishes use, not authorability; preserve exact destinations, guards, deferred flow and unresolved witnesses.',
      },
      {
        channel: 'composition',
        status: observations?.referenceIndex ? 'partial' : 'unavailable',
        reads: [read(`${facts}/sourceObservations/referenceIndex`), read(`/${sourceKey}/observations`)],
        note: 'A settled render is a jsx reference in referenceIndexes that targets this declaration, has a verified binding and has no rejected-call signal; rejected calls are rejected-call signals on a stored reference and unknown callers are caller-unknown signals. Observed children never establish an exhaustive slot domain.',
      },
      {
        channel: 'dependencies',
        status: has(
          evidence.facts?.sourceClosure ??
            evidence.facts?.requiresParent ??
            evidence.facts?.referencedOrigins ??
            evidence.facts?.nonStatic,
        ),
        reads: [
          read(`${facts}/sourceClosure`),
          read(`${facts}/requiresParent`),
          read(`${facts}/referencedOrigins`),
          read(`${facts}/nonStatic`),
        ],
        note: 'Distinguish lexical reachability, runtime/context requirements and application-owned dependencies; none is automatically a required editable child.',
      },
      {
        channel: 'slots',
        status: has(component.sourceCandidates),
        reads: [
          read(`${base}/slots`),
          read(`${base}/sourceCandidates`),
          read(`${facts}/renderables`),
          read(`${facts}/childFilters`),
        ],
        note: 'Gather declared renderable inputs and restriction evidence; keep nested member attachments inside their containing input.',
      },
      {
        channel: 'coverage',
        status: has(observations),
        reads: [
          read(`${facts}/sourceObservations/coverage`),
          read(`${facts}/sourceObservations/omissions`),
          read(`${facts}/sourceClosure`),
          { operation: 'list', pointer: `/${sourceKey}` },
        ],
        note: 'Retain capture, compiler, reference and caller bounds, unavailable evidence and omitted continuations; partial evidence remains partial.',
      },
    ],
  };
  return { ...draft, digest: contentDigest(draft) };
}
