export const shellArgument = (value: string): string => "'" + value.replace(/'/g, "'\"'\"'") + "'";
