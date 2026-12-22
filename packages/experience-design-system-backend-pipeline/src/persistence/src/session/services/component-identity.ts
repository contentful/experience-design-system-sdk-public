import { readGenerationReviewDraft } from '../repositories/generation-review-drafts.js';
import { remoteComponentId } from '../repositories/components.js';
import {
  boundKeySql,
  replaceRemoteBindings,
  type HeldBinding,
  type RemoteBinding,
} from '../repositories/remote-bindings.js';
import { withTransaction } from '../repositories/shared/with-transaction.js';
import type { ExistingComponent } from '../../../../steps/generation/src/types/existing-entities.js';
import type { DatabaseSync } from 'node:sqlite';

/** Exact matches win; ambiguous case matches and local collisions retain their generated IDs. */
export function resolveComponentIds(
  generatedIds: readonly string[],
  existingIds: readonly string[],
): Map<string, string> {
  const generated = [...new Set(generatedIds)];
  const existing = [...new Set(existingIds)];
  return new Map(
    generated.map((id) => {
      const matches = existing.filter((candidate) => candidate.toLowerCase() === id.toLowerCase());
      const collision = generated.some((candidate) => candidate !== id && candidate.toLowerCase() === id.toLowerCase());
      return [id, !existing.includes(id) && matches.length === 1 && !collision ? matches[0]! : id];
    }),
  );
}

export interface BindableComponent {
  component_id: string;
  name: string;
  props: ReadonlyArray<{ name: string }>;
  slots: ReadonlyArray<{ name: string }>;
}

export interface RemoteBindingPlan {
  bindings: RemoteBinding[];
  held: HeldBinding[];
}

interface Side {
  id: string;
  name: string;
  shape: ReadonlySet<string>;
}

type Score = readonly [exact: number, shape: number];

const shapeOf = (props: Iterable<string>, slots: Iterable<string>): Set<string> =>
  new Set([...[...props].map((name) => `p:${name}`), ...[...slots].map((name) => `s:${name}`)]);

function similarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;
  for (const key of a) if (b.has(key)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

const compare = (a: Score, b: Score): number => a[0] - b[0] || a[1] - b[1];

function best<T>(options: readonly T[], score: (option: T) => Score): { top: T[]; unique: boolean } {
  let top: T[] = [];
  let high: Score | undefined;
  for (const option of options) {
    const value = score(option);
    const order = high === undefined ? 1 : compare(value, high);
    if (order > 0) [top, high] = [[option], value];
    else if (order === 0) top.push(option);
  }
  return { top, unique: top.length === 1 };
}

function matchGroup(locals: Side[], remotes: Side[], plan: RemoteBindingPlan): void {
  if (locals.length === 1 && remotes.length === 1) {
    plan.bindings.push({ componentId: locals[0]!.id, remoteComponentId: remotes[0]!.id, basis: 'name' });
    return;
  }
  const score = (local: Side, remote: Side): Score => [
    local.name === remote.name ? 1 : 0,
    similarity(local.shape, remote.shape),
  ];
  const exactOnly = (local: Side, remote: Side): Score => [score(local, remote)[0], 0];
  let openLocals = [...locals];
  let openRemotes = [...remotes];
  for (;;) {
    const pairs = openLocals.flatMap((local) => {
      const choice = best(openRemotes, (remote) => score(local, remote));
      const remote = choice.top[0]!;
      const back = best(openLocals, (other) => score(other, remote));
      return choice.unique && back.unique && back.top[0] === local ? [{ local, remote }] : [];
    });
    if (pairs.length === 0) break;
    for (const { local, remote } of pairs) {
      const byName =
        best(openRemotes, (other) => exactOnly(local, other)).unique &&
        best(openLocals, (other) => exactOnly(other, remote)).unique;
      plan.bindings.push({ componentId: local.id, remoteComponentId: remote.id, basis: byName ? 'name' : 'shape' });
    }
    const bound = new Set(pairs.flatMap(({ local, remote }) => [local, remote]));
    openLocals = openLocals.filter((local) => !bound.has(local));
    openRemotes = openRemotes.filter((remote) => !bound.has(remote));
    if (openLocals.length === 0 || openRemotes.length === 0) return;
  }
  for (const local of openLocals) {
    const tied = new Set(best(openRemotes, (remote) => score(local, remote)).top);
    for (const remote of openRemotes)
      if (tied.has(remote) || best(openLocals, (other) => score(other, remote)).top.includes(local))
        plan.held.push({ componentId: local.id, remoteComponentId: remote.id });
  }
}

export function planRemoteBindings(
  locals: readonly BindableComponent[],
  remotes: readonly ExistingComponent[],
): RemoteBindingPlan {
  const groups = new Map<string, { locals: Side[]; remotes: Side[] }>();
  for (const remote of remotes) {
    const key = remote.sys.id.toLowerCase();
    const group = groups.get(key) ?? { locals: [], remotes: [] };
    group.remotes.push({
      id: remoteComponentId(remote.sys.id),
      name: remote.sys.id,
      shape: shapeOf(
        [...remote.contentProperties, ...remote.designProperties].map((property) => property.id),
        remote.slots.map((slot) => slot.id),
      ),
    });
    groups.set(key, group);
  }
  for (const local of locals)
    groups.get(local.name.toLowerCase())?.locals.push({
      id: local.component_id,
      name: local.name,
      shape: shapeOf(
        local.props.map((prop) => prop.name),
        local.slots.map((slot) => slot.name),
      ),
    });
  const plan: RemoteBindingPlan = { bindings: [], held: [] };
  for (const group of groups.values()) if (group.locals.length > 0) matchGroup(group.locals, group.remotes, plan);
  return plan;
}

export function bindRemoteComponents(
  db: DatabaseSync,
  sessionId: string,
  locals: readonly BindableComponent[],
  remotes: readonly ExistingComponent[],
): RemoteBindingPlan {
  const plan = planRemoteBindings(locals, remotes);
  replaceRemoteBindings(db, sessionId, plan.bindings, plan.held);
  return plan;
}

export function alignComponentIds(db: DatabaseSync, sessionId: string, existingIds: readonly string[]): void {
  const components = db
    .prepare(
      `SELECT c.name, c.component_id, c.cdf_schema, ${boundKeySql('c')} AS key FROM raw_components c WHERE c.session_id = ?`,
    )
    .all(sessionId) as {
    name: string;
    component_id: string;
    cdf_schema: string | null;
    key: string;
  }[];
  const keys = new Map<string, string | null>();
  for (const { name, key } of components) keys.set(name, keys.has(name) ? null : key);
  const resolveReference = (name: string): string => {
    const key = keys.get(name);
    if (key !== undefined) return key ?? name;
    return resolveComponentIds([name], existingIds).get(name)!;
  };
  const updateDraft = db.prepare('UPDATE raw_components SET cdf_schema = ? WHERE session_id = ? AND component_id = ?');
  withTransaction(db, () => {
    for (const component of components) {
      const draft = readGenerationReviewDraft(component.cdf_schema);
      if (!draft) continue;
      for (const slot of Object.values(draft.entry.$slots ?? {})) {
        if (Array.isArray(slot.$allowedComponents))
          slot.$allowedComponents = slot.$allowedComponents.map((name) =>
            typeof name === 'string' ? resolveReference(name) : name,
          );
      }
      if (draft.allowedComponentNames)
        draft.allowedComponentNames = [...new Set(draft.allowedComponentNames.map(resolveReference))];
      updateDraft.run(JSON.stringify(draft), sessionId, component.component_id);
    }
  });
}
