import { createHash } from 'node:crypto';

export function signalId(category: string, subject: string | null, pointer: string): string {
  return createHash('sha256')
    .update(JSON.stringify([category, subject, pointer]))
    .digest('hex');
}
