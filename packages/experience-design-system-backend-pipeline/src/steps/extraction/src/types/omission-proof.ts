import { z } from 'zod';

const SourceRangeSchema = z
  .object({ startOffset: z.number().int().nonnegative(), endOffset: z.number().int().nonnegative() })
  .strict();

const OmissionProofSchema = z
  .object({
    kind: z.enum(['runtime-callback']),
    textHash: z.string().min(1),
    declaration: SourceRangeSchema,
    evidence: z.array(SourceRangeSchema).min(1),
  })
  .strict();

export type OmissionProof = z.infer<typeof OmissionProofSchema>;

export function readOmissionProof(stored: string | null, textHash: string | null | undefined): OmissionProof | null {
  if (stored === null) return null;
  const proof = OmissionProofSchema.parse(JSON.parse(stored));
  return proof.textHash === textHash ? proof : null;
}
