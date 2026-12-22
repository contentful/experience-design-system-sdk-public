export function resolveBedrock(explicit?: boolean): boolean {
  return explicit ?? process.env.EDS_BEDROCK === '1';
}
