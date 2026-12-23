import { strongComponents } from '../../../source-evidence/indexed-evidence/lineage.js';

export interface ChildrenFirstGroup {
  members: number[];
  children: number[];
}

export function childrenFirstGroups(
  ids: readonly string[],
  links: ReadonlyArray<readonly [parent: string, child: string]>,
): ChildrenFirstGroup[] {
  const known = new Set(ids);
  const next = new Map<string, string[]>();
  for (const [parent, child] of links) {
    if (!known.has(parent) || !known.has(child)) continue;
    const children = next.get(parent);
    if (children) children.push(child);
    else next.set(parent, [child]);
  }
  const group = strongComponents(ids, next);
  const groups: ChildrenFirstGroup[] = [];
  ids.forEach((id, index) => (groups[group.get(id)!] ??= { members: [], children: [] }).members.push(index));
  for (const [parent, children] of next)
    for (const child of children) {
      const from = groups[group.get(parent)!]!;
      const to = group.get(child)!;
      if (to !== group.get(parent) && !from.children.includes(to)) from.children.push(to);
    }
  for (const entry of groups) entry.children.sort((a, b) => a - b);
  return groups;
}

export function runChildrenFirst<T, R>(
  items: readonly T[],
  groups: readonly ChildrenFirstGroup[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const parents = groups.map((): number[] => []);
  groups.forEach((entry, index) => entry.children.forEach((child) => parents[child]!.push(index)));
  const height: number[] = [];
  for (let index = groups.length - 1; index >= 0; index--)
    height[index] = Math.max(-1, ...parents[index]!.map((parent) => height[parent]!)) + 1;
  const waiting = groups.map((entry) => entry.children.length);
  const remaining = groups.map((entry) => entry.members.length);
  const groupOf: number[] = [];
  groups.forEach((entry, index) => entry.members.forEach((member) => (groupOf[member] = index)));
  const ready: number[] = [];
  const release = (index: number) => {
    ready.push(...groups[index]!.members);
    ready.sort((a, b) => height[groupOf[b]!]! - height[groupOf[a]!]! || a - b);
  };
  groups.forEach((_, index) => waiting[index] === 0 && release(index));
  const results: R[] = new Array(items.length);
  let active = 0;
  let finished = 0;
  return new Promise((resolve, reject) => {
    const launch = () => {
      if (finished === items.length) return resolve(results);
      while (active < concurrency && ready.length) {
        const member = ready.shift()!;
        active++;
        worker(items[member]!, member).then((result) => {
          results[member] = result;
          active--;
          finished++;
          const index = groupOf[member]!;
          if (--remaining[index]! === 0)
            for (const parent of parents[index]!) if (--waiting[parent]! === 0) release(parent);
          launch();
        }, reject);
      }
    };
    launch();
  });
}
