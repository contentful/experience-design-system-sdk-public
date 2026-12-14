export function buildClaudeArgs(
  modelArg: string[],
  promptArg: string[],
  conversation?: { id?: string },
  readableDirectories: readonly string[] = [],
  tools?: readonly string[],
  strictMcpConfig = false,
): string[] {
  return [
    '--print',
    ...readableDirectories.map((directory) => `--add-dir=${directory}`),
    ...(tools ? [`--tools=${tools.join(',')}`] : []),
    ...(strictMcpConfig ? ['--strict-mcp-config'] : []),
    ...(conversation ? ['--output-format', 'stream-json', '--verbose'] : []),
    ...(conversation?.id ? ['--resume', conversation.id] : []),
    ...modelArg,
    ...promptArg,
  ];
}
