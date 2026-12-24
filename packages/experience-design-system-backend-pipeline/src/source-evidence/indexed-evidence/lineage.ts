export interface LineageLink {
  parent: string;
  kind: string;
  slot: string;
  child: string;
}

export interface LineageEdge {
  depth: number;
  parent: string;
  kind: string;
  slot?: string;
  child: string;
  cycle?: true;
}

export interface ComponentTree {
  root: string;
  nodes: Record<string, { name?: string; openSignals: number; findings?: boolean }>;
  down?: LineageEdge[];
  up?: LineageEdge[];
  truncated?: true;
}

export function strongComponents(
  starts: Iterable<string>,
  next: ReadonlyMap<string, readonly string[]>,
): Map<string, number> {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const group = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  let counter = 0;
  let groups = 0;
  const visit = (node: string) => {
    index.set(node, counter);
    low.set(node, counter++);
    stack.push(node);
    onStack.add(node);
  };
  const work: Array<[string, number]> = [];
  for (const start of starts) {
    if (index.has(start)) continue;
    visit(start);
    work.push([start, 0]);
    while (work.length) {
      const frame = work[work.length - 1]!;
      const [node, position] = frame;
      const targets = next.get(node) ?? [];
      if (position < targets.length) {
        frame[1]++;
        const target = targets[position]!;
        if (!index.has(target)) {
          visit(target);
          work.push([target, 0]);
        } else if (onStack.has(target)) low.set(node, Math.min(low.get(node)!, index.get(target)!));
        continue;
      }
      work.pop();
      const caller = work[work.length - 1]?.[0];
      if (caller !== undefined) low.set(caller, Math.min(low.get(caller)!, low.get(node)!));
      if (low.get(node) !== index.get(node)) continue;
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        group.set(member, groups);
      } while (member !== node);
      groups++;
    }
  }
  return group;
}

export function walkLineage(
  root: string,
  links: readonly LineageLink[],
  direction: 'down' | 'up',
  maximumDepth = Infinity,
): { edges: LineageEdge[]; depths: Map<string, number> } {
  const near = (link: LineageLink) => (direction === 'down' ? link.parent : link.child);
  const far = (link: LineageLink) => (direction === 'down' ? link.child : link.parent);
  const next = new Map<string, string[]>();
  for (const link of links) next.set(near(link), [...(next.get(near(link)) ?? []), far(link)]);
  const depths = new Map([[root, 0]]);
  for (const queue = [root]; queue.length; ) {
    const node = queue.shift()!;
    for (const target of next.get(node) ?? [])
      if (!depths.has(target)) {
        depths.set(target, depths.get(node)! + 1);
        queue.push(target);
      }
  }
  const group = strongComponents([root], next);
  const edges = links
    .filter((link) => depths.has(near(link)) && depths.get(near(link))! < maximumDepth)
    .map((link): LineageEdge => {
      const from = depths.get(near(link))!;
      const cycle = group.get(near(link)) === group.get(far(link)) && depths.get(far(link))! <= from;
      return {
        depth: from + 1,
        parent: link.parent,
        kind: link.kind,
        ...(link.slot ? { slot: link.slot } : {}),
        child: link.child,
        ...(cycle ? { cycle: true as const } : {}),
      };
    })
    .sort(
      (a, b) =>
        a.depth - b.depth ||
        a.parent.localeCompare(b.parent) ||
        a.kind.localeCompare(b.kind) ||
        (a.slot ?? '').localeCompare(b.slot ?? '') ||
        a.child.localeCompare(b.child),
    );
  return { edges, depths };
}
