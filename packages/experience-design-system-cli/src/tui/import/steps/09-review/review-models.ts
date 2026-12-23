import type { CdfReviewEntry } from './types.js';

const inFamily = (row: CdfReviewEntry, ownerId: string): boolean =>
  row.componentId === ownerId || row.entry.$model?.componentId === ownerId;

export function modelFamilyOwner(rows: readonly CdfReviewEntry[], current: CdfReviewEntry): string | undefined {
  if (current.entry.$model) return current.entry.$model.componentId;
  return rows.some((row) => row.entry.$model?.componentId === current.componentId) ? current.componentId : undefined;
}

export function replaceModelFamily(
  rows: readonly CdfReviewEntry[],
  ownerId: string,
  family: readonly CdfReviewEntry[],
): CdfReviewEntry[] {
  const start = rows.findIndex((row) => inFamily(row, ownerId));
  if (start < 0 || family.length === 0) return [...rows];
  const previous = new Map(rows.filter((row) => inFamily(row, ownerId)).map((row) => [row.componentId, row.status]));
  const fresh = family.map((row) => ({ ...row, status: previous.get(row.componentId) ?? row.status }));
  const rest = (part: readonly CdfReviewEntry[]) => part.filter((row) => !inFamily(row, ownerId));
  return [...rest(rows.slice(0, start)), ...fresh, ...rest(rows.slice(start))];
}
