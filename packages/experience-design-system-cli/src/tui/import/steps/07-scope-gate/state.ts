import { acceptCascade, rejectCascade, reachableCycleMembers, type ScopeGraph } from './graph/index.js';
import { isAiFlagged } from './sidebar/ai-flag.js';
import type { Decision, ScopeComponent, ScopeDecisions } from './types.js';

// Everything that used to be inline `useState` handlers in ScopeGateStep.

export type DecisionState = Map<string, Decision>;

export type DecisionAction =
  | { type: 'accept'; id: string }
  | { type: 'reject'; id: string }
  | { type: 'toggle-all' }
  | { type: 'accept-unflagged' };

function apply(state: DecisionState, entries: Iterable<[string, Decision]>): DecisionState {
  const next = new Map(state);
  for (const [id, decision] of entries) next.set(id, decision);
  return next;
}

export function reduceDecisions(
  state: DecisionState,
  action: DecisionAction,
  components: ScopeComponent[],
  graph: ScopeGraph,
): DecisionState {
  switch (action.type) {
    case 'accept': {
      if (state.get(action.id) === 'accepted') return state;
      return apply(
        state,
        acceptCascade(graph, action.id).map((id): [string, Decision] => [id, 'accepted']),
      );
    }
    case 'reject': {
      if (state.get(action.id) === 'rejected') return state;
      const { toReject, toDeselect } = rejectCascade(graph, action.id);
      return apply(state, [
        ...toReject.map((id): [string, Decision] => [id, 'rejected']),
        ...toDeselect.map((id): [string, Decision] => [id, 'undecided']),
      ]);
    }
    case 'toggle-all': {
      const nonCycle = components.filter((c) => !graph.cycleParticipants.has(c.componentId)).map((c) => c.componentId);
      const anyNotAccepted = nonCycle.some((id) => state.get(id) !== 'accepted');
      if (anyNotAccepted) {
        return apply(state, [
          ...nonCycle.map((id): [string, Decision] => [id, 'accepted']),
          ...reachableCycleMembers(graph, nonCycle).map((id): [string, Decision] => [id, 'accepted']),
        ]);
      }
      return apply(state, [
        ...nonCycle.map((id): [string, Decision] => [id, 'rejected']),
        ...components
          .filter((c) => graph.cycleParticipants.has(c.componentId) && state.get(c.componentId) === 'accepted')
          .map((c): [string, Decision] => [c.componentId, 'undecided']),
      ]);
    }
    case 'accept-unflagged': {
      const seeds = components
        .filter((c) => !graph.cycleParticipants.has(c.componentId) && !isAiFlagged(c))
        .map((c) => c.componentId);
      return apply(state, [
        ...seeds.map((id): [string, Decision] => [id, 'accepted']),
        ...reachableCycleMembers(graph, seeds).map((id): [string, Decision] => [id, 'accepted']),
      ]);
    }
  }
}

export function rejectNeedsConfirmation(graph: ScopeGraph, id: string, state: DecisionState): boolean {
  if (state.get(id) === 'rejected') return false;
  const { toReject, toDeselect } = rejectCascade(graph, id);
  const ancestors = toReject.filter((n) => n !== id);
  return ancestors.length + toDeselect.length >= 2;
}

/** Everything not accepted counts as rejected, as legacy's `partition` did. */
export function partitionDecisions(components: ScopeComponent[], state: DecisionState): ScopeDecisions {
  const accepted: string[] = [];
  const rejected: string[] = [];
  for (const c of components) {
    if (state.get(c.componentId) === 'accepted') accepted.push(c.componentId);
    else rejected.push(c.componentId);
  }
  return { accepted, rejected };
}
