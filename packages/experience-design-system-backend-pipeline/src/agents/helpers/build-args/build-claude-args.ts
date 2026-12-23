export function buildClaudeArgs(
  modelArg: string[],
  promptArg: string[],
  conversation?: { id?: string },
  readableDirectories: readonly string[] = [],
  tools?: readonly string[],
  strictMcpConfig = false,
  grant?: readonly string[],
): string[] {
  return [
    '--print',
    ...readableDirectories.map((directory) => `--add-dir=${directory}`),
    ...(grant ?? (tools ? [`--tools=${tools.join(',')}`] : [])),
    ...(strictMcpConfig ? ['--strict-mcp-config'] : []),
    ...(conversation ? ['--output-format', 'stream-json', '--verbose'] : []),
    ...(conversation?.id ? ['--resume', conversation.id] : []),
    ...modelArg,
    ...promptArg,
  ];
}
