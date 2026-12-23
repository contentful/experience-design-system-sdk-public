import { createLocalCliAgentInvoker } from '../../../agents/invoker/create-local-cli-agent-invoker.js';
import type { AgentName } from '../../../agents/types/agent-name.js';
import { openAgentReplyStore } from '../../../persistence/src/agent-replies/agent-reply-store.js';
import { openPipelineDb } from '../../../persistence/src/session/repositories/db.js';
import { countSavedModelInputs } from '../../../persistence/src/session/repositories/model-selections.js';
import { getPipelineDbPath } from '../../../persistence/src/session/helpers/pipeline-db-path.js';
import { openCapturedSource } from '../../../persistence/src/session/repositories/source-evidence-store/reader.js';
import { sessionReadCommand } from '../../../source-evidence/indexed-evidence/read-command.js';
import {
  acceptedModelWork,
  runModelExploration,
  type ModelExplorationProgress,
  type ModelExplorationResult,
} from '../../../steps/models/src/services/run-model-exploration.js';
import type { ImportGenerationInput } from '../types.js';

export async function exploreModels(
  input: ImportGenerationInput,
  onProgress: (event: ModelExplorationProgress) => void,
): Promise<ModelExplorationResult> {
  const dbPath = getPipelineDbPath();
  const db = openPipelineDb(dbPath);
  const empty: ModelExplorationResult = { explored: 0, held: 0, saved: 0, warnings: [], promptChars: [] };
  try {
    const work = acceptedModelWork(db, input.sessionId, input.decisions.accepted);
    if (work.length === 0) return empty;
    const opened = openCapturedSource(db, input.sessionId);
    if (opened.readiness !== 'ready') {
      const inputs = work.flatMap((component) => component.inputs);
      const saved = countSavedModelInputs(db, input.sessionId, inputs);
      return {
        ...empty,
        saved,
        held: inputs.length - saved,
        warnings: [`Models not named: captured source unavailable (${opened.reason})`],
      };
    }
    const replies = input.agentReplies && openAgentReplyStore(input.agentReplies);
    try {
      return await runModelExploration({
        db,
        dbPath,
        sessionId: input.sessionId,
        work,
        files: {
          fileById: (fileId) => opened.authority.fileById(fileId),
          bindLocation: (location) => opened.authority.bindLocation(location),
        },
        invoker: createLocalCliAgentInvoker({}),
        agent: input.agent as AgentName,
        ...(input.agentModel ? { model: input.agentModel } : {}),
        readCommand: sessionReadCommand(),
        ...(replies ? { replies } : {}),
        onProgress,
      });
    } finally {
      replies?.close();
      opened.authority.close();
    }
  } finally {
    db.close();
  }
}
