import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { PALETTE } from '../../theme.js';
import { readExperimentalSetting, writeExperimentalSetting, type ExperimentalSetting } from './experimental-store.js';
import { startDebugRun, finishDebugRun } from '../../debug-store.js';
import { ControlHints } from '@tui/shared/components/ControlHints.js';
import { createTrail, diffSnapshots, scrubError, type Snapshot } from '@tui/shared/debug-trail.js';

const snapshotOf = (setting: ExperimentalSetting): Snapshot => ({ quickResume: String(setting.quickResume) });

type Notice = { kind: 'success' | 'error'; text: string };

export function ExperimentalScreen({ onDone }: { onDone: () => void }): React.ReactElement {
  const [setting, setSetting] = useState<ExperimentalSetting | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const visit = useRef({ trail: createTrail(), before: undefined as Snapshot | undefined, error: '' }).current;

  useEffect(() => {
    readExperimentalSetting().then((loaded) => {
      setSetting(loaded);
      visit.before = snapshotOf(loaded);
      startDebugRun({
        flow: 'settings/experimental',
        step: '01-experimental',
        menuOption: 'Experimental',
        inputs: { ...loaded },
      });
    });
  }, []);

  const toggleQuickResume = (current: ExperimentalSetting): void => {
    const quickResume = !current.quickResume;
    writeExperimentalSetting({ quickResume })
      .then(() => {
        setSetting({ ...current, quickResume });
        visit.trail.record('saved quickResume');
        setNotice({ kind: 'success', text: `Saved: quick resume is ${quickResume ? 'on' : 'off'}` });
      })
      .catch((err: unknown) => {
        visit.error = scrubError(err, []);
        visit.trail.record('saving quickResume failed');
        setNotice({ kind: 'error', text: `Not saved: ${err instanceof Error ? err.message : String(err)}` });
      });
  };

  useInput((input, key) => {
    if (!setting) return;

    if (key.return || input === ' ') {
      toggleQuickResume(setting);
      return;
    }
    if (key.escape || input === 'q') {
      const change = diffSnapshots(visit.before ?? snapshotOf(setting), snapshotOf(setting));
      void finishDebugRun({
        outputs: {
          ...setting,
          ...change,
          actions: visit.trail.entries(),
          ...(visit.error ? { error: visit.error } : {}),
        },
        status: visit.error ? 'error' : 'success',
        exitMethod: change.changed ? 'saved' : 'discarded',
      });
      onDone();
    }
  });

  return (
    <Box flexDirection="column" paddingX={2} paddingY={1}>
      <Text bold>Settings › Experimental</Text>
      <Text> </Text>
      {setting ? (
        <>
          <Box gap={1}>
            <Text color={PALETTE.accent}>❯</Text>
            <Text bold color={PALETTE.accent}>
              Quick resume:
            </Text>
            <Text bold color={setting.quickResume ? PALETTE.success : PALETTE.muted}>
              {setting.quickResume ? 'On' : 'Off'}
            </Text>
          </Box>
          <Text color={PALETTE.muted}>Reuse agent replies from earlier runs of this project. Experimental.</Text>
          <Text> </Text>
          {notice ? (
            <Text color={notice.kind === 'success' ? PALETTE.success : PALETTE.error}>
              {notice.kind === 'success' ? '✓' : '✗'} {notice.text}
            </Text>
          ) : null}
        </>
      ) : (
        <Text color={PALETTE.muted}>Loading…</Text>
      )}
      <Text> </Text>
      <ControlHints
        hints={[
          { keys: '⏎/Space', label: 'toggle' },
          { keys: 'Esc/q', label: 'back' },
        ]}
      />
    </Box>
  );
}
