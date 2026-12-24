import { z } from 'zod';
import type { SourceFactLocation } from '../candidates/types.js';

const StoredOmissionProofSchema = z
  .object({
    kind: z.enum(['runtime-callback']),
    calls: z
      .array(
        z
          .object({
            fileId: z.string().min(1),
            start: z.number().int().nonnegative(),
            end: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type StoredOmissionProof = z.infer<typeof StoredOmissionProofSchema>;

export interface OmissionProof {
  kind: StoredOmissionProof['kind'];
  calls: SourceFactLocation[];
}

export function storableOmissionProof(proof: OmissionProof | undefined): StoredOmissionProof | null {
  if (!proof) return null;
  const calls: StoredOmissionProof['calls'] = [];
  for (const { binding, fileId, startOffset, endOffset } of proof.calls) {
    if (binding !== 'verified' || !fileId || startOffset == null || endOffset == null) return null;
    calls.push({ fileId, start: startOffset, end: endOffset });
  }
  return { kind: proof.kind, calls };
}

export function storedOmissionProof(proof: OmissionProof | undefined): string | null {
  const stored = storableOmissionProof(proof);
  return stored && JSON.stringify(stored);
}

export function loadOmissionProof(stored: string | null): OmissionProof | undefined {
  const proof = readOmissionProof(stored);
  if (!proof) return undefined;
  return {
    kind: proof.kind,
    calls: proof.calls.map(({ fileId, start, end }) => ({
      fileId,
      canonicalPath: null,
      textHash: null,
      startLine: null,
      endLine: null,
      startOffset: start,
      endOffset: end,
      binding: 'verified',
    })),
  };
}

export function readOmissionProof(stored: string | null): StoredOmissionProof | null {
  if (stored === null) return null;
  try {
    const result = StoredOmissionProofSchema.safeParse(JSON.parse(stored));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
