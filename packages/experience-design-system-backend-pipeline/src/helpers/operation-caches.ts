const clears = new Set<() => void>();

export function registerOperationCache(clear: () => void): void {
  clears.add(clear);
}

export function clearOperationCaches(): void {
  for (const clear of clears) clear();
}
