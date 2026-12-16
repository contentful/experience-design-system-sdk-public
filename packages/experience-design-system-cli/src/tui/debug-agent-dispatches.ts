import type { AgentDispatchContext } from '@contentful/experience-design-system-backend-pipeline/agent-dispatch';

const count = (value: number): string => value.toLocaleString('en-US');

function contextParts(dispatch: AgentDispatchContext): string[] {
  const { peak_input_tokens: peak, last_input_tokens: last, context_window: window } = dispatch;
  if (peak === undefined || last === undefined) return ['context size not reported by this agent'];
  return [
    `${dispatch.requests} ${dispatch.requests === 1 ? 'request' : 'requests'}`,
    `input tokens peak ${count(peak)}, last ${count(last)}`,
    ...(window ? [`context window ${count(window)} (${Math.round((peak / window) * 100)}% at peak)`] : []),
  ];
}

export function agentDispatchLines(dispatches: readonly AgentDispatchContext[]): string[] {
  if (dispatches.length === 0) return [];
  return [
    `Agent dispatches: ${dispatches.length}`,
    ...dispatches.map((dispatch, index) => {
      const parts = [
        `${index + 1}. ${dispatch.purpose ? `${dispatch.purpose} · ` : ''}${dispatch.agent}`,
        ...(dispatch.model ? [dispatch.model] : []),
        ...contextParts(dispatch),
        ...(dispatch.turns !== undefined ? [`${dispatch.turns} ${dispatch.turns === 1 ? 'turn' : 'turns'}`] : []),
        ...(dispatch.duration_ms !== undefined ? [`${(dispatch.duration_ms / 1000).toFixed(1)}s`] : []),
        ...(dispatch.exit_code !== 0 ? [`exit ${dispatch.exit_code}`] : []),
        ...(dispatch.timed_out ? ['timed out'] : []),
        ...(dispatch.ended ? [dispatch.ended] : []),
      ];
      return `  ${parts.join(' · ')}`;
    }),
  ];
}
