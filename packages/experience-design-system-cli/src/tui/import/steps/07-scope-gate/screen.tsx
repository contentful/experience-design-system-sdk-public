import React, { useEffect, useMemo } from 'react';
import { Box, Text } from 'ink';
import { startDebugRun, finishDebugRun } from '@tui/debug-store.js';
import { StepHeader } from '@tui/shared/components/StepHeader.js';
import { scopeGateLog } from './log.js';
import { TokensColumn } from './panels/tokens-column.js';
import { loadTokenRows } from '../05-token-review/load.js';
import { longestEntries } from '../05-token-review/logic.js';
import { CyclesPanel } from './panels/cycles-panel.js';
import { LineagePanel } from './panels/lineage-panel.js';
import { RejectPrompt } from './panels/reject-prompt.js';
import { CompactControlBar } from './sidebar/components/CompactControlBar.js';
import { CounterStrip } from './sidebar/components/CounterStrip.js';
import { GotoBanner } from './sidebar/components/GotoBanner.js';
import { GroupedSidebar } from './sidebar/components/GroupedSidebar.js';
import { HelpOverlay, type HelpSection } from './sidebar/components/HelpOverlay.js';
import { SearchMatchSummary } from './sidebar/components/SearchMatchSummary.js';
import { createSidebarViewsHelpSection } from './sidebar/sidebar-help.js';
import { PALETTE } from '@tui/theme.js';
import type { ScopeComponent, ScopeDecisions } from './types.js';
import { useScopeGate } from './use-scope-gate.js';

interface ScopeGateScreenProps {
  sessionId: string;
  components: ScopeComponent[];
  tokensPath?: string;
  projectPath?: string;
  onConfirm: (decisions: ScopeDecisions) => void;
  onQuit: () => void;
}

const HELP_SECTIONS: HelpSection[] = [
  {
    title: 'Navigation',
    entries: [
      { keys: '↑ / ↓', label: 'Move cursor' },
      { keys: 'Tab / Shift-Tab', label: 'Switch column (components / tokens)' },
      { keys: 'Enter', label: 'Jump to row in main column' },
    ],
  },
  {
    title: 'Selection',
    entries: [
      { keys: 'a', label: 'Accept' },
      { keys: 'r', label: 'Reject' },
      { keys: 'A', label: 'Toggle all' },
      { keys: 'Y', label: 'Accept non-flagged' },
    ],
  },
  createSidebarViewsHelpSection(false),
  {
    title: 'Panels',
    entries: [
      { keys: 'c', label: 'Cycle list' },
      { keys: 'd', label: 'Show slot dependencies' },
      { keys: 'l', label: "Where it's used, what it contains, possible models" },
      { keys: 'x', label: 'Review flags' },
    ],
  },
  { title: 'Search', entries: [{ keys: '/', label: 'Search' }] },
  {
    title: 'General',
    entries: [
      { keys: 'f', label: 'Continue' },
      { keys: 'h', label: 'Close help' },
      { keys: 'q', label: 'Quit' },
    ],
  },
];

// Layout and panels only. State and keys are in use-scope-gate.ts, the decisions in state.ts, the graph in graph/, the
// column sizes in columns.ts and what a key means in keymap.ts.
export function ScopeGateScreen({
  sessionId,
  components,
  tokensPath,
  projectPath,
  onConfirm,
  onQuit,
}: ScopeGateScreenProps): React.ReactElement {
  const tokens = useMemo(() => {
    const loaded = tokensPath ? loadTokenRows(tokensPath) : undefined;
    return loaded?.ok ? loaded.rows : [];
  }, [tokensPath]);
  const longest = useMemo(() => longestEntries(tokens), [tokens]);

  useEffect(() => {
    startDebugRun({ flow: 'import/scope-gate', step: '07-scope-gate', menuOption: 'Scope gate' });
  }, []);

  const gate = useScopeGate({
    sessionId,
    components,
    tokenCount: tokens.length,
    tokensWidth: longest.path + longest.value + 10,
    projectPath,
    onConfirm: (decisions) => {
      const { summary, data } = scopeGateLog({ components, tokenCount: tokens.length, decisions, projectPath });
      void finishDebugRun({ summary, outputs: data, status: 'success', exitMethod: 'saved' });
      onConfirm(decisions);
    },
    onQuit: () => {
      const { summary, data } = scopeGateLog({ components, tokenCount: tokens.length, decisions: null, projectPath });
      void finishDebugRun({ summary, outputs: data, status: 'success', exitMethod: 'discarded' });
      onQuit();
    },
  });
  const { search, graph, columnPlan, panelLayout, counters } = gate;

  if (gate.showHelp) {
    return <HelpOverlay sections={HELP_SECTIONS} handleInput={false} onClose={gate.closeHelp} />;
  }

  return (
    <Box flexDirection="column">
      <StepHeader step="scope-gate" />
      <Box flexDirection="column" paddingX={2}>
        <Box flexDirection="row" flexWrap="wrap">
          <CounterStrip counters={counters} totalWidth={gate.totalWidth} />
          {gate.aiExcludedCount > 0 && (
            <Text color={PALETTE.muted}>
              {`${gate.aiExcludedCount} component${gate.aiExcludedCount === 1 ? '' : 's'} flagged by AI`}
              {gate.aiRows.length > 0 && <Text color={PALETTE.accent}>{' — press [x] to see why'}</Text>}
            </Text>
          )}
        </Box>
        {tokens.length > 0 && columnPlan.layout === 'single' && (
          <Text color={PALETTE.muted}>
            {`${tokens.length} design token${tokens.length === 1 ? '' : 's'} will be imported. Widen the terminal to list them.`}
          </Text>
        )}
        {graph.cycles.length > 0 && (
          <Box marginTop={1}>
            <Text color={PALETTE.muted}>
              If you must have components with cycles, select them together into the generate step and then use the
              editor to fix them.
            </Text>
          </Box>
        )}

        <Box flexDirection="row" alignItems="stretch">
          {gate.aiRationalePanelOpen ? (
            <GotoBanner
              title={`Review flags (${gate.aiExcludedCount})`}
              rows={gate.aiRows}
              cursor={gate.aiCursor}
              maxRows={gate.panelMaxRows}
              width={columnPlan.main}
              footerHint="[↑/↓] move · [Enter] jump · [x/Esc] close"
            />
          ) : (
            <GroupedSidebar
              items={gate.groupedItems}
              cycleParticipants={graph.cycleParticipants}
              selectedIdx={gate.visibleRows[gate.safeCursor]?.itemIdx ?? -1}
              selectedRowIdx={gate.safeCursor}
              onSelect={() => {}}
              expandedGroups={gate.expandedGroups}
              onToggleExpanded={gate.toggleExpanded}
              width={columnPlan.main}
              height={panelLayout.height}
              title="Components"
              wrapLabels
              focused={gate.focusedColumn === 'main'}
              scrollOffset={gate.scrollOffset}
              visibleCount={gate.visibleCount}
              showFlatTier={false}
              selectionStateByKey={gate.selectionStateByKey}
              aiFlaggedByKey={gate.aiFlaggedByKey}
              dimPredicate={gate.dimPredicate}
              visibleRows={gate.visibleRows}
              emptyMessage={gate.emptyMessage}
              viewMode={gate.columnOneView}
              graph={graph.nodes}
            />
          )}
          {columnPlan.layout === 'two-column' && (
            <>
              <Box width={2} flexShrink={0} />
              <TokensColumn
                width={columnPlan.tokens}
                tokens={tokens}
                cursor={gate.safeTokensCursor}
                focused={gate.focusedColumn === 'tokens'}
                height={panelLayout.height}
                title={`Design tokens (${tokens.length}) · read only`}
                visibleCount={panelLayout.sideVisibleCount}
              />
            </>
          )}
        </Box>

        {gate.lineageOpen && (
          <LineagePanel
            read={gate.lineage}
            title={gate.lineageTitle}
            models={gate.lineageModels}
            labelOf={gate.scopeLabel}
            width={columnPlan.main}
            maxLines={gate.lineageLines}
          />
        )}
        {gate.cyclesPanelOpen && (
          <CyclesPanel cycles={gate.slotCycles} cursor={gate.cyclesCursor} labelOf={gate.labelOf} />
        )}
        {gate.pendingRejectCascade && <RejectPrompt pending={gate.pendingRejectCascade} />}

        <SearchMatchSummary
          open={search.searchOpen}
          query={search.searchQuery}
          matches={search.searchQuery ? gate.searchMatches.length : 0}
          total={components.length}
          autocompleteCandidates={search.autocompleteCandidates}
          marginTop={1}
        />

        <CompactControlBar
          hasGroupRoots={gate.hasGroupRoots}
          lineageOpen={gate.lineageOpen}
          searchActive={search.searchOpen || search.searchQuery.length > 0}
        />
      </Box>
    </Box>
  );
}
