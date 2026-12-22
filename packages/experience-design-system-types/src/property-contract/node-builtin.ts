export const nodeBuiltin = <T>(name: string): T | undefined =>
  (
    globalThis as typeof globalThis & { process?: { getBuiltinModule?: (name: string) => unknown } }
  ).process?.getBuiltinModule?.(name) as T | undefined;
