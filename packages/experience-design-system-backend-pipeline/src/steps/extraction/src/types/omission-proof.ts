import { z } from 'zod';

const SourceRangeSchema = z
  .object({ startOffset: z.number().int().nonnegative(), endOffset: z.number().int().nonnegative() })
  .strict();

const OmissionProofSchema = z
  .object({
    kind: z.enum(['runtime-callback']),
    evidence: z.array(SourceRangeSchema).min(1),
  })
  .strict();

export type OmissionProof = z.infer<typeof OmissionProofSchema>;

export interface OmissionProofSubject {
  name: string;
  sourceStartLine: number | null;
  sourceEndLine: number | null;
  capturedText: string | null;
}

const escape = (text: string): string => text.replace(/[$]/g, '\\$&');

function parse(stored: string): OmissionProof | null {
  try {
    const result = OmissionProofSchema.safeParse(JSON.parse(stored));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function readOmissionProof(stored: string | null, subject: OmissionProofSubject): OmissionProof | null {
  const { name, sourceStartLine, sourceEndLine, capturedText } = subject;
  if (stored === null || capturedText === null || sourceStartLine === null || sourceEndLine === null) return null;
  const proof = parse(stored);
  if (!proof) return null;
  const declaration = capturedText
    .split('\n')
    .slice(sourceStartLine - 1, sourceEndLine)
    .join('\n');
  if (!new RegExp(`(^|[^\\w$])${escape(name)}\\s*\\?\\s*:`).test(declaration)) return null;
  const call = new RegExp(`^(?:[A-Za-z_$][\\w$]*\\.)?${escape(name)}(?:\\?\\.)?\\(`);
  const current = proof.evidence.every(
    ({ startOffset, endOffset }) =>
      startOffset < endOffset &&
      endOffset <= capturedText.length &&
      call.test(capturedText.slice(startOffset, endOffset)) &&
      capturedText[endOffset - 1] === ')',
  );
  return current ? proof : null;
}
