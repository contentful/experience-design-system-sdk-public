import type { GeneratePrompt } from '../../src/orchestrators/run-generate-components-session/helpers/measure-generate-prompt.js';

export const generatePrompt = (text: string): GeneratePrompt => ({
  text,
  inputs: {
    readToolUsageInline: 'READ work',
    componentAllowlistInline: '[]',
    tokensInline: undefined,
    tokenMapInline: undefined,
    space: null,
  },
});
