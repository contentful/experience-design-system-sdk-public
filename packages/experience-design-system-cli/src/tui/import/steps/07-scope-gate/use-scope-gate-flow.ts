import { useEffect, useMemo, useState } from 'react';
import { startDebugRun, finishDebugRun } from '@tui/debug-store.js';
import { loadScopeGate } from './load.js';
import { scopeGateLoadFailureLog } from './log.js';
import type { ScopeDecisions, ScopeGateLoad } from './types.js';

export type ScopeGateFlow =
  | { status: 'failed'; message: string }
  | { status: 'deciding'; load: Extract<ScopeGateLoad, { ok: true }>; confirm: (decisions: ScopeDecisions) => void }
  | { status: 'confirmed'; decisions: ScopeDecisions };

interface Deps {
  load: typeof loadScopeGate;
}

const realDeps: Deps = { load: loadScopeGate };

export function useScopeGateFlow(sessionId: string | undefined, deps: Deps = realDeps): ScopeGateFlow | undefined {
  const loaded = useMemo(() => (sessionId ? deps.load(sessionId) : undefined), [sessionId]);
  const [confirmed, setConfirmed] = useState<{ sessionId: string; decisions: ScopeDecisions }>();

  useEffect(() => {
    if (!sessionId || !loaded || loaded.ok) return;
    startDebugRun({ flow: 'import/scope-gate', step: '07-scope-gate', menuOption: 'Scope gate' });
    const { summary, data } = scopeGateLoadFailureLog(sessionId, loaded.message);
    void finishDebugRun({ summary, outputs: data, status: 'error', exitMethod: 'discarded' });
  }, [sessionId, loaded]);

  if (!sessionId || !loaded) return undefined;
  if (!loaded.ok) return { status: 'failed', message: loaded.message };
  if (confirmed?.sessionId === sessionId) return { status: 'confirmed', decisions: confirmed.decisions };
  return {
    status: 'deciding',
    load: loaded,
    confirm: (decisions) => setConfirmed({ sessionId, decisions }),
  };
}
