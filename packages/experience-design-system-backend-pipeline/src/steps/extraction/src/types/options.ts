import type { ComponentObservationLimits } from './component-source-observations.js';
import type { ComponentFactCollectors } from './component-facts.js';
export interface ExtractorOptions {
  evidenceFilePaths?: readonly string[];
  componentFactCollectors?: ComponentFactCollectors;
  sourceClosureMaxIterations?: number;
  componentObservationLimits?: Partial<ComponentObservationLimits>;
  resolveUnreachable?: 'auto' | 'always' | 'never';
  projectRoot?: string;
  signal?: AbortSignal;
}
