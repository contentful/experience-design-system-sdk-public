export type PropCategory = 'content' | 'design' | 'state';

export interface ComparedProp {
  key: string;
  type: string;
  category?: PropCategory;
  required?: boolean;
  allowedValues?: readonly unknown[];
  tokens?: readonly string[];
}

export interface ComparedSlot {
  key: string;
  required?: boolean;
  children?: readonly string[];
}

export interface ComparedComponent {
  props: readonly ComparedProp[];
  slots: readonly ComparedSlot[];
}

export interface Change<T> {
  proposed: T;
  current: T;
}

export interface SetChange<T> {
  added: T[];
  removed: T[];
}

export interface PropDifference {
  key: string;
  type: Change<string>;
  category?: Change<PropCategory>;
  required?: Change<boolean>;
  allowedValues?: SetChange<unknown>;
  tokens?: SetChange<string>;
}

export interface SlotDifference {
  key: string;
  required?: Change<boolean>;
  children?: SetChange<string>;
}

export interface ComponentDifferences {
  props: { added: ComparedProp[]; removed: ComparedProp[]; matched: PropDifference[] };
  slots: { added: ComparedSlot[]; removed: ComparedSlot[]; matched: SlotDifference[] };
}

function stated<T>(proposed: T | undefined, current: T | undefined): Change<T> | undefined {
  return proposed === undefined || current === undefined || proposed === current ? undefined : { proposed, current };
}

function setChange<T>(
  proposed: readonly T[] | undefined,
  current: readonly T[] | undefined,
  key: (value: T) => string,
): SetChange<T> | undefined {
  if (proposed === undefined || current === undefined) return undefined;
  const currentKeys = new Set(current.map(key));
  const proposedKeys = new Set(proposed.map(key));
  const added = proposed.filter((value) => !currentKeys.has(key(value)));
  const removed = current.filter((value) => !proposedKeys.has(key(value)));
  return added.length || removed.length ? { added, removed } : undefined;
}

function pair<T extends { key: string; category?: PropCategory }>(proposed: readonly T[], current: readonly T[]) {
  const unpaired = new Map<string, T[]>();
  for (const item of current) unpaired.set(item.key, [...(unpaired.get(item.key) ?? []), item]);
  const added: T[] = [];
  const matched: Array<readonly [T, T]> = [];
  for (const item of proposed) {
    const candidates = unpaired.get(item.key) ?? [];
    const index = Math.max(
      0,
      candidates.findIndex((candidate) => candidate.category === item.category),
    );
    const other = candidates.splice(index, 1)[0];
    if (other) matched.push([item, other]);
    else added.push(item);
  }
  const removed = current.filter((item) => unpaired.get(item.key)!.includes(item));
  return { added, removed, matched };
}

const defined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;

export function compareComponents(proposed: ComparedComponent, current: ComparedComponent): ComponentDifferences {
  const props = pair(proposed.props, current.props);
  const slots = pair(proposed.slots, current.slots);
  return {
    props: {
      added: props.added,
      removed: props.removed,
      matched: props.matched.map(([mine, theirs]) =>
        defined({
          key: mine.key,
          type: { proposed: mine.type, current: theirs.type },
          category: stated(mine.category, theirs.category),
          required: stated(mine.required, theirs.required),
          allowedValues: setChange(mine.allowedValues, theirs.allowedValues, (value) => JSON.stringify(value)),
          tokens: setChange(mine.tokens, theirs.tokens, String),
        }),
      ),
    },
    slots: {
      added: slots.added,
      removed: slots.removed,
      matched: slots.matched.map(([mine, theirs]) =>
        defined({
          key: mine.key,
          required: stated(mine.required, theirs.required),
          children: setChange(mine.children, theirs.children, String),
        }),
      ),
    },
  };
}
