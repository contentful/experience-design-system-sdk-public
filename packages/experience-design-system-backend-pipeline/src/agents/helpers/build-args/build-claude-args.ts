export function buildClaudeArgs(
  modelArg: string[],
  promptArg: string[],
  conversation?: { id?: string },
  tools?: readonly string[],
  strictMcpConfig = false,
  grant?: readonly string[],
): string[] {
  return [
    '--print',
    ...(grant ?? (tools ? [`--tools=${tools.join(',')}`] : [])),
    ...(strictMcpConfig ? ['--strict-mcp-config'] : []),
    ...(conversation ? ['--output-format', 'stream-json', '--verbose'] : []),
    ...(conversation?.id ? ['--resume', conversation.id] : []),
    ...modelArg,
    ...promptArg,
  ];
}
