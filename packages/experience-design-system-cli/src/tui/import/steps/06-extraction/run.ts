import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  checkAgentAuth,
  fetchAndPersistExistingContentfulEntities,
  loadRawComponents,
  openPipelineDb,
  parsePromptOverrides,
  replaceRemoteComponents,
  resolvePromptOverride,
  runCompactExtractAndComposeSession,
  runGenerateTokensSession,
  type AgentName,
  type RunExtractAndComposeSessionRequest,
  type RunExtractAndComposeSessionResponse,
  type FetchAndPersistFailure,
  type FetchAndPersistResult,
} from '@contentful/experience-design-system-backend-pipeline';
import { findSkillPath } from './find-skill-path.js';
import { readImportBreakdown } from './import-breakdown.js';
import { agentAuthMessage, applyProgressEvent, initialProgress, noComponentsMessage } from './logic.js';
import { runSelection } from './selection.js';
import type { ExtractionHandoff } from '@contentful/experience-design-system-types/handoff';
import type { ExtractionInput, ExtractionProgress, ExtractionResult, SelectionStats } from './types.js';

const TOKENS_SKILL_PATH = findSkillPath('generate-tokens.md');

type Failure = Extract<ExtractionResult, { ok: false }>;

type TokenGenerationResult =
  | { ok: true; tokensPath: string; tokenSessionId: string | null; tokenCount: number }
  | { ok: false; step: 'generate tokens'; message: string };

/** The outside world the stage talks to, so the order of events can be tested without a network, an agent or a CLI. */
export interface ExtractionDeps {
  checkAgentAuth: typeof checkAgentAuth;
  fetchEntities: (
    credentials: NonNullable<ExtractionInput['credentials']>,
    outDir: string,
  ) => Promise<FetchAndPersistResult>;
  runExtractAndComposeSession: (
    request: RunExtractAndComposeSessionRequest,
  ) => Promise<RunExtractAndComposeSessionResponse | Awaited<ReturnType<typeof runCompactExtractAndComposeSession>>>;
  runGenerateTokensSession: typeof runGenerateTokensSession;
  /** Returns what the agent was asked and gave back, for the debug log. */
  runSelection: (options: Parameters<typeof runSelection>[0]) => Promise<SelectionStats | void>;
  storeRemoteComponents: (sessionId: string, sysIds: string[]) => void;
}

const realDeps: ExtractionDeps = {
  checkAgentAuth,
  fetchEntities,
  runExtractAndComposeSession: runCompactExtractAndComposeSession,
  runGenerateTokensSession,
  runSelection,
  storeRemoteComponents,
};

const fail = (step: Failure['step'], message: string): Failure => ({ ok: false, step, message });
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Runs the stage. The jobs overlap exactly as they did when extract was a
 * subprocess:
 *
 *   entities fetch ───────────────────┐
 *   extract + compose (isolated) ── returns (components saved) ─┴─ selection agent (waits for fetch) ── result
 *   token generation            (only when the tokens are not being reused)
 *
 * Selection starts once extraction has saved the components. When more than one
 * job fails, the error reported is the first of: extract, no components,
 * selection, token generation.
 */
export async function runExtraction(
  input: ExtractionInput,
  onProgress: (progress: ExtractionProgress) => void,
  deps: ExtractionDeps = realDeps,
): Promise<ExtractionResult> {
  const outDir = input.outDir ?? join(resolve(input.projectPath), '.contentful');
  let progress = initialProgress({
    hasCredentials: input.credentials !== null,
    hasRawTokens: input.rawTokensPath !== '',
  });
  const update = (change: Partial<ExtractionProgress>): void => {
    progress = { ...progress, ...change };
    onProgress(progress);
  };
  onProgress(progress);

  const auth = await deps.checkAgentAuth(input.agent as AgentName);
  if (auth === 'not-found' || auth === 'unauthenticated') {
    return fail(`${input.agent} auth check`, agentAuthMessage(input.agent, auth));
  }

  let selectionPrompt: { promptText?: string; promptPath?: string };
  try {
    selectionPrompt = await resolveSelectionPrompt(input.promptOverrides);
  } catch (error) {
    return fail('selection agent', errorMessage(error));
  }

  // Token generation runs at the same time as everything else, when there is a raw tokens file to generate from.
  const tokenGeneration: Promise<TokenGenerationResult | null> =
    input.rawTokensPath !== ''
      ? deps
          .runGenerateTokensSession({
            rawTokensPath: input.rawTokensPath,
            outDir,
            agent: input.agent as AgentName,
            ...(input.agentModel ? { agentModel: input.agentModel } : {}),
            promptOverrides: input.promptOverrides,
            skillPath: TOKENS_SKILL_PATH,
            ...(input.agentReplies ? { agentReplies: input.agentReplies } : {}),
          })
          .then((result): TokenGenerationResult => {
            update({ tokens: 'complete' });
            return {
              ok: true,
              tokensPath: result.tokensPath,
              tokenSessionId: result.tokenSessionId,
              tokenCount: result.tokenCount,
            };
          })
          .catch((error: unknown): TokenGenerationResult => {
            update({ tokens: 'failed' });
            return {
              ok: false,
              step: 'generate tokens',
              message: error instanceof Error ? error.message : String(error),
            };
          })
      : Promise.resolve(null);

  // The entities fetch starts before extraction, and selection waits for it.
  let existingEntitiesPath: string | null = null;
  let existingEntitiesFailure: FetchAndPersistFailure | undefined;
  let remoteComponentIds: string[] | undefined;
  const entities: Promise<boolean> | null = input.credentials
    ? deps.fetchEntities(input.credentials, outDir).then((fetched) => {
        if (fetched.ok) {
          existingEntitiesPath = fetched.path;
          remoteComponentIds = fetched.entities.components.map((component) => component.sys.id);
        } else existingEntitiesFailure = fetched;
        update({ existingEntities: fetched.ok ? 'complete' : 'failed' });
        return fetched.ok;
      })
    : null;

  let selection: Promise<void> | null = null;
  let selectionError: unknown;
  let selectionStats: SelectionStats | undefined;
  const startSelection = (sessionId: string): void => {
    if (selection) return;
    selection = (async () => {
      if (entities) await entities;
      const stats = await deps.runSelection({
        sessionId,
        agent: input.agent as AgentName,
        model: input.agentModel,
        ...selectionPrompt,
        ...(input.agentReplies ? { agentReplies: input.agentReplies } : {}),
      });
      if (stats) selectionStats = stats;
    })()
      .catch((error: unknown) => {
        selectionError = error;
      })
      .finally(() => update({ selection: 'complete' }));
  };

  let extracted: Awaited<ReturnType<ExtractionDeps['runExtractAndComposeSession']>>;
  try {
    extracted = await deps.runExtractAndComposeSession({
      projectPath: input.projectPath,
      outDir,
      filePaths: input.filePaths,
      agent: input.agent,
      ...(input.agentModel ? { agentModel: input.agentModel } : {}),
      promptOverrides: input.promptOverrides,
      onProgress: (event) => update(applyProgressEvent(progress, event)),
    });
  } catch (error) {
    return fail('analyze extract', errorMessage(error));
  }

  const componentCount = 'componentCount' in extracted ? extracted.componentCount : extracted.components.length;
  if (componentCount > 0) startSelection(extracted.sessionId);
  if (selection) await selection;
  if (!selection && entities) await entities;

  if (componentCount === 0) return fail('analyze extract', noComponentsMessage(input.projectPath));
  if (selectionError) return fail('selection agent', errorMessage(selectionError));
  if (remoteComponentIds) {
    try {
      deps.storeRemoteComponents(extracted.sessionId, remoteComponentIds);
    } catch (error) {
      return fail('fetch existing entities', errorMessage(error));
    }
  }

  const tokens = await tokenGeneration;
  if (tokens && !tokens.ok) return fail(tokens.step, tokens.message);

  const extraction: ExtractionHandoff = {
    sessionId: extracted.sessionId,
    outDir,
    // With no raw tokens file nothing is generated, and the later steps read an empty path as "no tokens".
    tokensPath: tokens?.ok ? tokens.tokensPath : '',
    tokenSessionId: tokens?.ok ? tokens.tokenSessionId : null,
    tokenCount: tokens?.ok ? tokens.tokenCount : 0,
    existingEntitiesPath,
    existingEntitiesStatus:
      progress.existingEntities === 'complete' || progress.existingEntities === 'failed'
        ? progress.existingEntities
        : 'idle',
    compositionPhase: extracted.compositionPhase,
  };
  let components: Parameters<typeof readImportBreakdown>[0]['components'];
  try {
    components = 'components' in extracted ? extracted.components : savedComponents(extracted.sessionId);
  } catch (error) {
    return fail('analyze extract', errorMessage(error));
  }
  const imported = await readImportBreakdown({ filePaths: input.filePaths, components, existingEntitiesPath });
  return {
    ok: true,
    extraction,
    diagnostics: {
      imported,
      ...(selectionStats ? { selection: selectionStats } : {}),
      ...(existingEntitiesFailure ? { existingEntities: existingEntitiesFailure } : {}),
    },
  };
}

function savedComponents(sessionId: string) {
  const db = openPipelineDb();
  try {
    return loadRawComponents(db, sessionId);
  } finally {
    db.close();
  }
}

function storeRemoteComponents(sessionId: string, sysIds: string[]): void {
  const db = openPipelineDb();
  try {
    replaceRemoteComponents(db, sessionId, sysIds);
  } finally {
    db.close();
  }
}

async function fetchEntities(
  credentials: NonNullable<ExtractionInput['credentials']>,
  outDir: string,
): Promise<FetchAndPersistResult> {
  try {
    await mkdir(outDir, { recursive: true });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return {
      ok: false,
      durationMs: 0,
      stage: 'write',
      error: errorMessage(error),
      ...(typeof code === 'string' ? { code } : {}),
    };
  }
  return fetchAndPersistExistingContentfulEntities({
    spaceId: credentials.spaceId,
    environmentId: credentials.environmentId,
    cmaToken: credentials.cmaToken,
    ...(credentials.host ? { host: credentials.host } : {}),
    outDir,
  });
}

/** The `--prompt select=…` override, as text or as a path, exactly as the wizard resolved it. */
async function resolveSelectionPrompt(overrides: string[]): Promise<{ promptText?: string; promptPath?: string }> {
  const { overrides: parsed, errors } = parsePromptOverrides(overrides);
  if (errors.length > 0) throw new Error(errors.join('; '));
  const select = parsed.get('select');
  if (select?.kind === 'text') return { promptText: select.value };
  if (select?.kind === 'path') {
    await resolvePromptOverride(select);
    return { promptPath: resolve(select.value) };
  }
  return {};
}
