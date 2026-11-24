export type CompositionCliOptions = {
  compositionRefresh?: boolean;
  noCache?: boolean;
};

export type ResolvedCompositionSources = {
  forceAgent: false;
};

export function resolveCompositionSources(_opts: CompositionCliOptions): ResolvedCompositionSources {
  return {
    forceAgent: false,
  };
}
