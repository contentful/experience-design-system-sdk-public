import { z } from 'zod';
import type { ExtractionDiagnostics } from '../../../../steps/extraction/index.js';

const diagnostics = z.object({
  schemaVersion: z.literal(1),
  reads: z
    .array(
      z.object({
        path: z.string(),
        kind: z.enum(['config', 'compiler', 'framework', 'virtual']),
        textHash: z.string().nullable(),
        byteLength: z.number().nonnegative(),
        outcome: z.enum(['read', 'unavailable']),
        reason: z.string().nullable(),
        binding: z.enum(['verified', 'changed', 'unverified', 'unavailable']).optional(),
      }),
    )
    .optional(),
  projects: z.array(
    z.object({
      root: z.string(),
      configPath: z.string().nullable(),
      configHash: z.string().nullable(),
      status: z.enum(['configured', 'fallback', 'invalid', 'ambiguous']),
      options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
      diagnostics: z.array(z.string()),
    }),
  ),
  modules: z.array(
    z.object({
      specifier: z.string(),
      fromPath: z.string(),
      outcome: z.enum(['resolved', 'unresolved', 'external', 'unavailable']),
      reason: z.string().nullable(),
    }),
  ),
  references: z.array(
    z.object({
      root: z.string(),
      configPath: z.string().nullable(),
      outcome: z.enum(['selected', 'fallback', 'missing', 'invalid', 'ambiguous', 'cycle', 'budget-exhausted']),
    }),
  ),
  coverage: z.enum(['complete-within-declared-bound', 'partial', 'unavailable']),
  limits: z.record(z.string(), z.number()),
  used: z.record(z.string(), z.number()),
}) satisfies z.ZodType<ExtractionDiagnostics>;

export function isExtractionDiagnosticsPayload(value: unknown): value is ExtractionDiagnostics {
  return diagnostics.safeParse(value).success;
}
