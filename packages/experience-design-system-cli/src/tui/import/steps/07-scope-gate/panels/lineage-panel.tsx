import React from 'react';
import { Box, Text } from 'ink';
import {
  isRemoteComponentId,
  remoteSysId,
  type ComponentTree,
  type LineageEdge,
  type ScopeComponentRow,
} from '@contentful/experience-design-system-backend-pipeline';
import { PALETTE } from '@tui/theme.js';
import { lineagePaneHeight } from '../sidebar/lineage-layout.js';
import type { LineageRead } from '../use-component-lineage.js';

interface LineageLine {
  text: string;
  depth: number;
  heading?: true;
  cycle?: true;
  muted?: true;
}

interface LineagePanelProps {
  read: LineageRead | undefined;
  title: string;
  models: ScopeComponentRow['models'];
  labelOf: (id: string) => string | undefined;
  width: number;
  maxLines: number;
}

function nodeLabel(tree: ComponentTree, id: string, labelOf: (id: string) => string | undefined): string {
  const name = tree.nodes[id]?.name;
  if (isRemoteComponentId(id)) return `${name ?? remoteSysId(id)} (space component)`;
  return labelOf(id) ?? name ?? id;
}

function walk(
  tree: ComponentTree,
  edges: readonly LineageEdge[],
  side: 'down' | 'up',
  labelOf: (id: string) => string | undefined,
): LineageLine[] {
  const near = (edge: LineageEdge) => (side === 'down' ? edge.parent : edge.child);
  const far = (edge: LineageEdge) => (side === 'down' ? edge.child : edge.parent);
  const lines: LineageLine[] = [];
  const expanded = new Set<string>();
  const visit = (node: string, depth: number) => {
    if (expanded.has(node)) return;
    expanded.add(node);
    const next = edges
      .filter((edge) => edge.depth === depth + 1 && near(edge) === node)
      .map((edge) => {
        const via = edge.slot ?? edge.kind;
        const label = nodeLabel(tree, far(edge), labelOf);
        return { edge, text: side === 'down' ? `${via} › ${label}` : `${label} › ${via}` };
      })
      .sort((a, b) => a.text.localeCompare(b.text));
    for (const { edge, text } of next) {
      lines.push({ text, depth: edge.depth, ...(edge.cycle ? { cycle: true as const } : {}) });
      if (!edge.cycle) visit(far(edge), edge.depth);
    }
  };
  visit(tree.root, 0);
  return lines;
}

function lineageLines(tree: ComponentTree, labelOf: (id: string) => string | undefined): LineageLine[] {
  const up = walk(tree, tree.up ?? [], 'up', labelOf);
  const down = walk(tree, tree.down ?? [], 'down', labelOf);
  return [
    { text: 'Used in', depth: 0, heading: true },
    ...(up.length ? up : [{ text: 'Nothing uses it', depth: 1, muted: true as const }]),
    { text: 'Contains', depth: 0, heading: true },
    ...(down.length ? down : [{ text: 'Nothing in its slots', depth: 1, muted: true as const }]),
    ...(tree.truncated ? [{ text: 'Showing the first 1000 links', depth: 0, muted: true as const }] : []),
  ];
}

function LineageRow({ line }: { line: LineageLine }): React.ReactElement {
  const indent = '  '.repeat(line.depth);
  if (line.heading) return <Text bold>{line.text}</Text>;
  return (
    <Text wrap="truncate-end" color={line.muted ? PALETTE.muted : undefined}>
      {indent + line.text}
      {line.cycle && <Text color={PALETTE.warning}>{' ↻ cycle'}</Text>}
    </Text>
  );
}

function modelLines(models: ScopeComponentRow['models']): LineageLine[] {
  if (!models.length) return [];
  return [
    { text: 'Possible models', depth: 0, heading: true },
    ...models.map((model) => ({ text: model.name, depth: 1 })),
  ];
}

export function LineagePanel({ read, title, models, labelOf, width, maxLines }: LineagePanelProps): React.ReactElement {
  if (maxLines === 0)
    return <Text color={PALETTE.muted}>{"Terminal too short to show where it's used · [l/Esc] close"}</Text>;
  const lines: LineageLine[] = !read
    ? [{ text: 'No component on this row', depth: 0, muted: true }]
    : [
        ...(read.ok
          ? lineageLines(read.tree, labelOf)
          : [{ text: `Unavailable: ${read.message}`, depth: 0, muted: true as const }]),
        ...modelLines(models),
      ];
  const shown = lines.length > maxLines ? lines.slice(0, maxLines - 1) : lines;
  const hidden = lines.length - shown.length;
  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor={PALETTE.border}
      paddingX={1}
      width={width}
      height={lineagePaneHeight(maxLines)}
    >
      <Text bold color={PALETTE.accent} wrap="truncate-end">
        {title}
      </Text>
      {shown.map((line, i) => (
        <LineageRow key={i} line={line} />
      ))}
      {hidden > 0 && <Text color={PALETTE.muted}>{`+${hidden} more`}</Text>}
      <Box flexGrow={1} />
      <Text color={PALETTE.muted}>[l/Esc] close</Text>
    </Box>
  );
}
