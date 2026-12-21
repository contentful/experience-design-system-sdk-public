import { createHash } from 'node:crypto';

export function signalId(category: string, subject: string | null, locator: string): string {
  return createHash('sha256')
    .update(JSON.stringify([category, subject, locator]))
    .digest('hex');
}
