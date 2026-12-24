import { strongComponents } from '../../../source-evidence/indexed-evidence/lineage.js';

export interface LinkGroup {
  members: number[];
  children: number[];
}

export interface GenerationPoolOptions {
  concurrency: number;
  warmUp: boolean;
}

export type WaitTurn = { state: 'settled' } | { state: 'cycle' } | { state: 'suspended'; resumed: Promise<void> };

export function linkGroups(
  ids: readonly string[],
  links: ReadonlyArray<readonly [parent: string, child: string]>,
): LinkGroup[] {
  const known = new Set(ids);
  const next = new Map<string, string[]>();
  for (const [parent, child] of links) {
    if (!known.has(parent) || !known.has(child)) continue;
    const children = next.get(parent);
    if (children) children.push(child);
    else next.set(parent, [child]);
  }
  const group = strongComponents(ids, next);
  const groups: LinkGroup[] = [];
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

export function runGenerationPool<T, R>(
  items: readonly T[],
  groups: readonly LinkGroup[],
  { concurrency, warmUp }: GenerationPoolOptions,
  worker: (item: T, index: number, wait: (child: number) => WaitTurn) => Promise<R>,
): Promise<R[]> {
  const parents = groups.map((): number[] => []);
  groups.forEach((entry, index) => entry.children.forEach((child) => parents[child]!.push(index)));
  const height: number[] = [];
  for (let index = groups.length - 1; index >= 0; index--)
    height[index] = Math.max(-1, ...parents[index]!.map((parent) => height[parent]!)) + 1;
  const groupOf: number[] = [];
  groups.forEach((entry, index) => entry.members.forEach((member) => (groupOf[member] = index)));
  const ready = items.map((_, index) => index).sort((a, b) => height[groupOf[b]!]! - height[groupOf[a]!]! || a - b);
  const resumable: Array<() => void> = [];
  const settled: boolean[] = items.map(() => false);
  const waiters = items.map((): Array<() => void> => []);
  const waitingOn = new Map<number, number>();
  const results: R[] = new Array(items.length);
  let active = 0;
  let finished = 0;
  let warming = warmUp && items.length > 1;
  return new Promise((resolve, reject) => {
    const launch = () => {
      if (finished === items.length) return resolve(results);
      while (active < (warming ? 1 : concurrency) && (resumable.length || ready.length)) {
        active++;
        const resume = resumable.shift();
        if (resume) resume();
        else start(ready.shift()!);
      }
    };
    const waitFor = (member: number, child: number): WaitTurn => {
      if (settled[child]) return { state: 'settled' };
      if (groupOf[child] === groupOf[member]) return { state: 'cycle' };
      for (let next: number | undefined = child; next !== undefined; next = waitingOn.get(next))
        if (next === member) return { state: 'cycle' };
      warming = false;
      waitingOn.set(member, child);
      const resumed = new Promise<void>((done) =>
        waiters[child]!.push(() => {
          waitingOn.delete(member);
          done();
        }),
      );
      active--;
      launch();
      return { state: 'suspended', resumed };
    };
    const start = (member: number) =>
      worker(items[member]!, member, (child) => waitFor(member, child)).then((result) => {
        results[member] = result;
        settled[member] = true;
        warming = false;
        resumable.push(...waiters[member]!.splice(0));
        active--;
        finished++;
        launch();
      }, reject);
    launch();
  });
}
