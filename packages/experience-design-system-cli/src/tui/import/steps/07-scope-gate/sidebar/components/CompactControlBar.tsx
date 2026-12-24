import { ControlHints } from '@tui/shared/components/ControlHints.js';

export function CompactControlBar({
  hasGroupRoots,
  searchActive,
  lineageOpen,
}: {
  hasGroupRoots: boolean;
  searchActive: boolean;
  lineageOpen?: boolean;
}) {
  return (
    <ControlHints
      hints={[
        { keys: '↑/↓', label: 'move' },
        { keys: 'a/r', label: 'accept/reject' },
        { keys: 'f', label: 'continue/finalize' },
        ...(hasGroupRoots ? [{ keys: 'space/E/C', label: 'expand/collapse' }] : []),
        ...(lineageOpen === undefined ? [] : [{ keys: 'l', label: 'used in, contains, models', active: lineageOpen }]),
        { keys: '/', label: 'search', active: searchActive },
        { keys: 'h', label: 'help' },
        { keys: 'q', label: 'quit' },
      ]}
    />
  );
}
