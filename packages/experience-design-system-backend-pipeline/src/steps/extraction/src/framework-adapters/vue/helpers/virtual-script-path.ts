import { canonicalSourceFactPath } from '../../../candidates/bind-source-candidates.js';

export const VIRTUAL_SUFFIX = '.source-evidence.ts';
const VIRTUAL_VUE_SUFFIX = `.vue${VIRTUAL_SUFFIX}`;

export function virtualScriptPath(filePath: string): string {
  return `${canonicalSourceFactPath(filePath)}${VIRTUAL_SUFFIX}`;
}

export function vueFilePath(path: string): string {
  return path.endsWith(VIRTUAL_VUE_SUFFIX) ? path.slice(0, -VIRTUAL_SUFFIX.length) : path;
}
