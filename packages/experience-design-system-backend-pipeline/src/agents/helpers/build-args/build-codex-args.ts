import { codexBedrockConfigArgs } from '../bedrock/codex-bedrock-config-args.js';

const UNUSED_CODEX_FEATURES = [
  'plugins',
  'apps',
  'memories',
  'image_generation',
  'browser_use',
  'computer_use',
  'in_app_browser',
  'tool_suggest',
  'skill_search',
  'goals',
];

const CODEX_SETUP_ARGS = [
  ...UNUSED_CODEX_FEATURES.flatMap((feature) => ['-c', `features.${feature}=false`]),
  '-c',
  'project_doc_max_bytes=0',
];

export function buildCodexArgs(
  modelArg: string[],
  promptArg: string[],
  bedrock: boolean,
  conversation?: { id?: string },
): string[] {
  const bedrockArgs = bedrock ? codexBedrockConfigArgs() : [];
  return [
    'exec',
    ...(conversation?.id ? ['resume'] : []),
    ...bedrockArgs,
    ...CODEX_SETUP_ARGS,
    ...modelArg,
    '--dangerously-bypass-approvals-and-sandbox',
    ...(conversation ? ['--json'] : []),
    ...(conversation?.id ? [conversation.id] : []),
    ...(conversation && !promptArg.length ? ['-'] : promptArg),
  ];
}
