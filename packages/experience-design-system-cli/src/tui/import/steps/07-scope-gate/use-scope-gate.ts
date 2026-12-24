import { useEffect, useMemo, useRef, useState } from 'react';
import { computeColumnWidths, computeCounters, computePanelLayout } from './columns.js';
import { findAllAncestors } from './graph/search-neighborhood.js';
import { computeDirectNeighborhood } from './graph/search-neighborhood.js';
import { fuzzyMatches } from './graph/fuzzy-search.js';
import { buildScopeGraph, rejectCascade, sidebarItems } from './graph/index.js';
import { resolveKey, type GateAction, type GateContext, type GateMode } from './keymap.js';
import { isAiFlagged } from './sidebar/ai-flag.js';
import { buildVisibleRows } from './sidebar/components/GroupedSidebar.js';
import { resolveGroupRoot } from './sidebar/group-collapse.js';
import { useSidebarSearchState } from './sidebar/hooks/sidebar-search-state.js';
import { useImmediateInput } from './sidebar/hooks/useImmediateInput.js';
import { useOverlayPanel } from './sidebar/hooks/useOverlayPanel.js';
import { useTerminalSize } from './sidebar/hooks/use-terminal-size.js';
import {
  computeLineagePaneLines,
  computeSidebarBudget,
  FALLBACK_ROWS,
  lineagePaneHeight,
} from './sidebar/lineage-layout.js';
import { collectExpandedGroupRoots, computeSidebarViewToggle } from './sidebar/sidebar-navigation.js';
import { handleSidebarSearchInput } from './sidebar/sidebar-input.js';
import {
  buildFlatDimPredicate,
  computeFilterKeys,
  describeEmptyFilter,
  intersectFilterKeys,
} from './sidebar/step-filters.js';
import { partitionDecisions, rejectNeedsConfirmation, reduceDecisions, type DecisionState } from './state.js';
import type { ScopeComponent, ScopeDecisions } from './types.js';
import { useComponentLineage } from './use-component-lineage.js';

// The state and the key handling of the gate. Everything legacy kept in one 1,064-line component, except what is drawn:
// the reducer (state.ts) decides what a decision changes, the keymap (keymap.ts) what a key means, and this hook puts
// the two together with the cursor, the panels and the search.

interface UseScopeGateOptions {
  sessionId: string;
  components: ScopeComponent[];
  tokenCount: number;
  tokensWidth: number;
  projectPath?: string;
  onConfirm: (decisions: ScopeDecisions) => void;
  onQuit: () => void;
}

type FocusedColumn = 'main' | 'tokens';

const fitScroll = (scroll: number, cursor: number, count: number): number =>
  Math.max(Math.min(scroll, cursor), cursor - count + 1, 0);

export interface PendingRejectCascade {
  target: string;
  label: string;
  ancestors: string[];
  descendants: string[];
}

export function useScopeGate({
  sessionId,
  components,
  tokenCount,
  tokensWidth,
  projectPath,
  onConfirm,
  onQuit,
}: UseScopeGateOptions) {
  const { columns: totalWidth, rows: terminalRows } = useTerminalSize();
  const columnPlan = useMemo(
    () => computeColumnWidths(totalWidth, tokenCount > 0, tokensWidth),
    [totalWidth, tokenCount, tokensWidth],
  );

  const [decisions, setDecisions] = useState<DecisionState>(new Map());
  const [nav, setNav] = useState<{ cursor: number; scrollOffset: number }>({ cursor: 0, scrollOffset: 0 });
  const [focusedColumn, setFocusedColumn] = useState<FocusedColumn>('main');
  const [tokensCursor, setTokensCursor] = useState(0);
  const [showDependencies, setShowDependencies] = useState(false);
  const [lineageOpen, setLineageOpen] = useState(false);
  const [cyclesPanelOpen, setCyclesPanelOpen] = useState(false);
  const [cyclesCursor, setCyclesCursor] = useState(0);
  const aiRationalePanel = useOverlayPanel({ toggleKey: 'x' });
  const [aiCursor, setAiCursor] = useState(0);
  const [pendingRejectCascade, setPendingRejectCascade] = useState<PendingRejectCascade | null>(null);
  const search = useSidebarSearchState();
  const {
    searchOpen,
    setSearchOpen,
    searchQuery,
    setSearchQuery,
    setAutocompleteCandidates,
    jumpFilterTarget,
    setJumpFilterTarget,
    columnOneView,
    setColumnOneView,
    activeFilters,
    setActiveFilters,
    showHelp,
    setShowHelp,
  } = search;

  const groupedItems = useMemo(() => sidebarItems(components, projectPath), [components, projectPath]);
  const labelById = useMemo(() => new Map(groupedItems.map((item) => [item.key, item.label])), [groupedItems]);
  const labelOf = (id: string): string => labelById.get(id) ?? id;
  const modelsById = useMemo(() => new Map(components.map((c) => [c.componentId, c.models ?? []])), [components]);
  const graph = useMemo(() => buildScopeGraph(components), [components]);
  const { cycles: slotCycles, cycleParticipants, cycleUnits, closures } = graph;
  const hasCycles = slotCycles.length > 0;
  const cyclesJumpables = useMemo(
    () => slotCycles.map((c, i) => ({ cycleIndex: i, jumpTarget: c.path[0] })),
    [slotCycles],
  );

  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => {
    const seed = new Set<string>(closures.keys());
    for (const p of cycleParticipants) seed.add(p);
    return seed;
  });
  const seededGroupsRef = useRef(closures.size > 0 || cycleParticipants.size > 0);
  useEffect(() => {
    if (seededGroupsRef.current) return;
    if (closures.size === 0 && cycleParticipants.size === 0) return;
    seededGroupsRef.current = true;
    const seed = new Set<string>(closures.keys());
    for (const p of cycleParticipants) seed.add(p);
    setExpandedGroups(seed);
  }, [closures, cycleParticipants]);

  const hasGroupRoots = useMemo(() => {
    if (cycleParticipants.size > 0) return true;
    for (const c of closures.values()) if (c.nodes.length > 1) return true;
    return false;
  }, [closures, cycleParticipants]);

  const toggleExpanded = (rootName: string): void => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(rootName)) next.delete(rootName);
      else next.add(rootName);
      return next;
    });
  };

  const brokenKeys = useMemo(() => new Set(components.filter(isAiFlagged).map((c) => c.componentId)), [components]);

  const dependencyFilterKeys = useMemo<Set<string> | undefined>(() => {
    if (!showDependencies) return undefined;
    const keys = new Set<string>();
    for (const [root, closure] of closures) {
      if (closure.nodes.length <= 1 || decisions.get(root) !== 'accepted') continue;
      for (const node of closure.nodes) keys.add(node.name);
    }
    for (const unit of cycleUnits.values()) {
      if (![...unit].some((name) => decisions.get(name) === 'accepted')) continue;
      for (const name of unit) keys.add(name);
    }
    return keys;
  }, [closures, cycleUnits, showDependencies, decisions]);

  const filterVisibleKeys = useMemo<Set<string> | undefined>(() => {
    if (jumpFilterTarget) return findAllAncestors(jumpFilterTarget, graph.nodes);
    const categoryKeys = computeFilterKeys({
      filters: activeFilters,
      data: { cycles: cycleParticipants, broken: brokenKeys },
    });
    const searchKeys = (() => {
      if (!searchQuery) return undefined;
      const matches = groupedItems.filter((it) => fuzzyMatches(searchQuery, it.label)).map((it) => it.key);
      if (matches.length === 0) return undefined;
      return computeDirectNeighborhood(matches, graph.nodes);
    })();
    return intersectFilterKeys(intersectFilterKeys(categoryKeys, searchKeys), dependencyFilterKeys);
  }, [
    jumpFilterTarget,
    activeFilters,
    cycleParticipants,
    brokenKeys,
    searchQuery,
    groupedItems,
    graph,
    dependencyFilterKeys,
  ]);

  const visibleRows = useMemo(
    () =>
      buildVisibleRows({
        items: groupedItems,
        cycleParticipants,
        expandedGroups,
        showFlatTier: false,
        viewMode: columnOneView,
        graph: graph.nodes,
        filterVisibleKeys,
      }),
    [groupedItems, cycleParticipants, expandedGroups, columnOneView, graph, filterVisibleKeys],
  );

  const emptyMessage =
    visibleRows.length === 0 && filterVisibleKeys !== undefined && !jumpFilterTarget
      ? describeEmptyFilter({ filters: activeFilters, slotDependencies: showDependencies })
      : undefined;

  const total = visibleRows.length;
  const safeCursor = Math.min(nav.cursor, Math.max(0, total - 1));
  const currentRow = visibleRows[safeCursor];
  const currentRowKey = currentRow && currentRow.itemIdx >= 0 ? groupedItems[currentRow.itemIdx]?.key : undefined;

  const selectionStateByKey = useMemo(() => {
    const map = new Map<string, 'accepted' | 'rejected' | 'undecided'>();
    for (const c of components) map.set(c.componentId, decisions.get(c.componentId) ?? 'undecided');
    return map;
  }, [components, decisions]);

  const aiFlaggedByKey = useMemo(() => new Map(components.map((c) => [c.componentId, isAiFlagged(c)])), [components]);

  const dimPredicate = useMemo(
    () => buildFlatDimPredicate({ viewMode: columnOneView, searchQuery, filterVisibleKeys }),
    [columnOneView, searchQuery, filterVisibleKeys],
  );

  const rows = terminalRows || FALLBACK_ROWS;
  const lineageLines = computeLineagePaneLines(rows);
  const { sidebarVisibleCount: visibleCount, panelMaxRows } = computeSidebarBudget({
    rows: rows - (lineageOpen ? lineagePaneHeight(lineageLines) : 0),
    panelOpen: false,
    entryCount: 0,
  });
  const panelLayout = useMemo(() => computePanelLayout(visibleCount), [visibleCount]);

  useEffect(() => {
    setNav((prev) => {
      const maxIdx = Math.max(0, visibleRows.length - 1);
      const nextCursor = Math.min(prev.cursor, maxIdx);
      const nextScroll = fitScroll(Math.min(prev.scrollOffset, maxIdx), nextCursor, visibleCount);
      if (nextCursor === prev.cursor && nextScroll === prev.scrollOffset) return prev;
      return { cursor: nextCursor, scrollOffset: nextScroll };
    });
  }, [visibleRows, visibleCount]);

  const searchMatches = useMemo(() => {
    if (!searchQuery) return [];
    return components.filter((c) => fuzzyMatches(searchQuery, c.name)).map((c) => c.componentId);
  }, [components, searchQuery]);

  const aiExcluded = components.filter(isAiFlagged);
  const aiRows = useMemo(
    () =>
      aiExcluded
        .filter((c) => c.aiReason !== null && c.aiReason !== undefined && c.aiReason !== '')
        .map((c) => ({ label: `${c.name} — ${c.aiReason}`, jumpTarget: c.componentId })),
    [aiExcluded],
  );

  const counters = useMemo(
    () => computeCounters(components, closures, selectionStateByKey),
    [components, closures, selectionStateByKey],
  );
  const safeTokensCursor = Math.min(tokensCursor, Math.max(0, tokenCount - 1));

  const focusedRowKey = (): string | undefined => {
    const row = visibleRows[safeCursor];
    if (!row) return undefined;
    switch (row.kind) {
      case 'standalone':
      case 'empty':
      case 'group-root':
      case 'group-child':
      case 'flat':
      case 'cycle':
        return row.itemIdx >= 0 ? groupedItems[row.itemIdx]?.key : undefined;
      default:
        return undefined;
    }
  };
  const lineageKey = focusedRowKey();
  const lineage = useComponentLineage(sessionId, lineageKey, lineageOpen && lineageLines > 0);

  const jumpCursorTo = (id: string): void => {
    let idx = -1;
    for (let i = 0; i < visibleRows.length; i++) {
      const row = visibleRows[i];
      if (row.itemIdx < 0) continue;
      if (groupedItems[row.itemIdx]?.key === id) {
        idx = i;
        break;
      }
    }
    if (idx < 0) return;
    setNav(({ scrollOffset: prev }) => {
      let nextScroll = prev;
      if (idx < prev) nextScroll = idx;
      else if (idx >= prev + visibleCount) nextScroll = idx - visibleCount + 1;
      return { cursor: idx, scrollOffset: nextScroll };
    });
  };

  const decide = (action: Parameters<typeof reduceDecisions>[1]): void =>
    setDecisions((prev) => reduceDecisions(prev, action, components, graph));

  const requestReject = (id: string): void => {
    if (decisions.get(id) === 'rejected') return;
    if (rejectNeedsConfirmation(graph, id, decisions)) {
      const { toReject, toDeselect } = rejectCascade(graph, id);
      setPendingRejectCascade({
        target: id,
        label: labelOf(id),
        ancestors: toReject
          .filter((n) => n !== id)
          .map(labelOf)
          .sort(),
        descendants: toDeselect.map(labelOf).sort(),
      });
      return;
    }
    decide({ type: 'reject', id });
  };

  const mode: GateMode = showHelp
    ? 'help'
    : pendingRejectCascade
      ? 'reject-prompt'
      : searchOpen
        ? 'search'
        : cyclesPanelOpen
          ? 'cycles'
          : aiRationalePanel.isOpen
            ? 'flags'
            : 'main';

  const context: GateContext = {
    focusedColumn,
    singleColumn: columnPlan.layout === 'single',
    hasCycles,
    hasFlagReasons: aiRows.length > 0,
    jumpFilterActive: jumpFilterTarget !== null,
    searchActive: searchQuery.length > 0,
    focusedListEmpty: focusedColumn === 'tokens' ? tokenCount === 0 : total === 0,
    lineageOpen,
  };

  const submitSearch = (): void => {
    const closeSearch = (): void => {
      setSearchOpen(false);
      setSearchQuery('');
      setAutocompleteCandidates([]);
    };
    if (!searchQuery || searchMatches.length === 0) {
      closeSearch();
      return;
    }
    const cursorId = currentRow && currentRow.itemIdx >= 0 ? groupedItems[currentRow.itemIdx]?.key : undefined;
    const rowItem = (i: number) => {
      const r = visibleRows[i];
      return r && r.itemIdx >= 0 ? groupedItems[r.itemIdx] : undefined;
    };
    let target: string | undefined;
    for (let i = safeCursor; i < visibleRows.length && !target; i++) {
      const item = rowItem(i);
      if (item && item.key !== cursorId && fuzzyMatches(searchQuery, item.label)) target = item.key;
    }
    for (let i = 0; i < visibleRows.length && !target; i++) {
      const item = rowItem(i);
      if (item && fuzzyMatches(searchQuery, item.label)) target = item.key;
    }
    if (target) jumpCursorTo(target);
    setSearchOpen(false);
  };

  const move = (delta: -1 | 1): void => {
    if (mode === 'cycles') {
      setCyclesCursor((c) => Math.max(0, Math.min(Math.max(0, cyclesJumpables.length - 1), c + delta)));
      return;
    }
    if (mode === 'flags') {
      setAiCursor((c) => Math.max(0, Math.min(Math.max(0, aiRows.length - 1), c + delta)));
      return;
    }
    if (focusedColumn === 'tokens') {
      setTokensCursor((c) => Math.max(0, Math.min(tokenCount - 1, c + delta)));
      return;
    }
    setNav(({ cursor: c, scrollOffset: prev }) => {
      if (delta < 0) {
        const next = c <= 0 ? 0 : c - 1;
        return { cursor: next, scrollOffset: Math.min(prev, next) };
      }
      const next = c >= total - 1 ? total - 1 : c + 1;
      return { cursor: next, scrollOffset: next >= prev + visibleCount ? next - visibleCount + 1 : prev };
    });
  };

  const perform = (action: GateAction): void => {
    switch (action.type) {
      case 'none':
        return;
      case 'quit':
        onQuit();
        return;
      case 'confirm':
        onConfirm(partitionDecisions(components, decisions));
        return;
      case 'close-help':
        setShowHelp(false);
        return;
      case 'answer-reject-prompt':
        if (action.confirm && pendingRejectCascade) decide({ type: 'reject', id: pendingRejectCascade.target });
        setPendingRejectCascade(null);
        return;
      case 'close-panel':
        setCyclesPanelOpen(false);
        return;
      case 'close-search':
        setSearchOpen(false);
        setSearchQuery('');
        setAutocompleteCandidates([]);
        return;
      case 'submit-search':
        submitSearch();
        return;
      case 'search-input':
        return;
      case 'clear-jump-filter':
        setJumpFilterTarget(null);
        return;
      case 'clear-search':
        setSearchQuery('');
        setAutocompleteCandidates([]);
        return;
      case 'move':
        move(action.delta);
        return;
      case 'jump-to-selected':
        if (mode === 'cycles') {
          const target = cyclesJumpables[cyclesCursor];
          if (target) jumpCursorTo(target.jumpTarget);
          setCyclesPanelOpen(false);
        } else if (mode === 'flags') {
          const row = aiRows[aiCursor];
          if (row) jumpCursorTo(row.jumpTarget);
          aiRationalePanel.close();
        }
        return;
      case 'accept': {
        const key = focusedRowKey();
        if (key) decide({ type: 'accept', id: key });
        return;
      }
      case 'reject': {
        const key = focusedRowKey();
        if (key) requestReject(key);
        return;
      }
      case 'toggle-all':
        decide({ type: 'toggle-all' });
        return;
      case 'accept-unflagged':
        decide({ type: 'accept-unflagged' });
        return;
      case 'toggle-group': {
        const key = focusedRowKey();
        const rootName = key ? resolveGroupRoot(key, closures, cycleParticipants) : undefined;
        if (rootName) toggleExpanded(rootName);
        return;
      }
      case 'expand-all':
        setExpandedGroups(collectExpandedGroupRoots(closures, cycleParticipants));
        return;
      case 'collapse-all':
        setExpandedGroups(new Set());
        return;
      case 'switch-column': {
        const order: FocusedColumn[] = ['main', 'tokens'];
        const at = order.indexOf(focusedColumn);
        setFocusedColumn(order[(at + action.delta + order.length) % order.length]);
        return;
      }
      case 'open-panel':
        if (action.panel === 'help') setShowHelp(true);
        else if (action.panel === 'search') setSearchOpen(true);
        else if (action.panel === 'cycles') {
          setCyclesPanelOpen(true);
          setCyclesCursor(0);
          aiRationalePanel.close();
        } else {
          aiRationalePanel.open();
          setAiCursor(0);
          setCyclesPanelOpen(false);
        }
        return;
      case 'toggle-dependencies':
        setShowDependencies((current) => !current);
        setNav({ cursor: 0, scrollOffset: 0 });
        return;
      case 'toggle-cycle-filter':
        setActiveFilters((prev) => {
          const next = new Set(prev);
          if (next.has('cycles')) next.delete('cycles');
          else next.add('cycles');
          return next;
        });
        return;
      case 'toggle-lineage':
        setLineageOpen((current) => !current);
        return;
      case 'toggle-jump-filter': {
        const target = focusedRowKey();
        if (target) setJumpFilterTarget((prev) => (prev === target ? null : target));
        return;
      }
      case 'toggle-view': {
        const next = computeSidebarViewToggle({
          currentView: columnOneView,
          currentKey: currentRowKey,
          currentScroll: nav.scrollOffset,
          visibleCount,
          items: groupedItems,
          cycleParticipants,
          expandedGroups,
          graph: graph.nodes,
        });
        setColumnOneView(next.view);
        setNav({ cursor: next.cursor, scrollOffset: next.scroll });
        return;
      }
    }
  };

  useImmediateInput((input, key) => {
    // the flags panel closes itself on its toggle key and Esc before the keymap sees them
    if (mode === 'flags' && aiRationalePanel.handleInput(input, key)) return;
    if (mode === 'search') {
      const action = resolveKey(mode, { input, ...key }, context);
      if (action.type === 'search-input') {
        handleSidebarSearchInput(input, key, {
          query: searchQuery,
          names: [...new Set(components.map((c) => c.name))],
          setQuery: setSearchQuery,
          setCandidates: setAutocompleteCandidates,
        });
        return;
      }
      perform(action);
      return;
    }
    perform(resolveKey(mode, { input, ...key }, context));
  });

  return {
    // layout
    totalWidth,
    columnPlan,
    panelLayout,
    visibleCount,
    panelMaxRows,
    // sidebar
    groupedItems,
    graph,
    labelOf,
    hasGroupRoots,
    expandedGroups,
    toggleExpanded,
    visibleRows,
    emptyMessage,
    safeCursor,
    scrollOffset: fitScroll(nav.scrollOffset, safeCursor, visibleCount),
    selectionStateByKey,
    aiFlaggedByKey,
    dimPredicate,
    columnOneView,
    focusedColumn,
    // panels
    showHelp,
    closeHelp: () => setShowHelp(false),
    cyclesPanelOpen,
    cyclesCursor,
    slotCycles,
    aiRationalePanelOpen: aiRationalePanel.isOpen,
    aiCursor,
    aiRows,
    aiExcludedCount: aiExcluded.length,
    pendingRejectCascade,
    lineageOpen,
    lineageLines,
    lineage,
    lineageTitle: lineageKey === undefined ? '' : labelOf(lineageKey),
    lineageModels: lineageKey === undefined ? [] : (modelsById.get(lineageKey) ?? []),
    scopeLabel: (id: string) => labelById.get(id),
    // token column
    safeTokensCursor,
    counters,
    // search
    search,
    searchMatches,
  };
}
