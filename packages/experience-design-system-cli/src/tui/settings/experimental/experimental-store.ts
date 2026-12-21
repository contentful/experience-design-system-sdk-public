import { join, resolve } from 'node:path';
import type { AgentReplyStoreLocation } from '@contentful/experience-design-system-backend-pipeline';
import { readSettings, updateSettings } from '@contentful/experience-design-system-types/config';

export type ExperimentalSetting = {
  quickResume: boolean;
};

async function readSaved(): Promise<Record<string, unknown>> {
  const { experimental } = await readSettings();
  return experimental && typeof experimental === 'object' ? (experimental as Record<string, unknown>) : {};
}

export async function readExperimentalSetting(): Promise<ExperimentalSetting> {
  const saved = await readSaved();
  return { quickResume: saved['quickResume'] === true };
}

export async function writeExperimentalSetting(change: Partial<ExperimentalSetting>): Promise<void> {
  await updateSettings({ experimental: { ...(await readSaved()), ...change } });
}

export async function quickResumeStore(
  projectPath: string,
  baseDir: string | undefined,
): Promise<AgentReplyStoreLocation | undefined> {
  if (!(await readExperimentalSetting()).quickResume) return undefined;
  return {
    file: join(resolve(baseDir ?? projectPath), '.contentful', 'agent-replies.sqlite'),
    projectPath: resolve(projectPath),
  };
}
