export function buildClaudeArgs(
  modelArg: string[],
  promptArg: string[],
  conversation?: { id?: string },
  readableDirectories: readonly string[] = [],
): string[] {
  return [
    '--print',
    ...readableDirectories.map((directory) => `--add-dir=${directory}`),
    ...(conversation ? ['--output-format', 'stream-json', '--verbose'] : []),
    ...(conversation?.id ? ['--resume', conversation.id] : []),
    ...modelArg,
    ...promptArg,
  ];
}
