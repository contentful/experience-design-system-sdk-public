export interface SelectAgentSummary {
  components: Array<{ id: string; name: string; description: string }>;
  tokens: { count: number; kinds: string[] };
}

export interface MapTokensSummary {
  tokens: Array<{ id: string; name: string; type: string }>;
}
