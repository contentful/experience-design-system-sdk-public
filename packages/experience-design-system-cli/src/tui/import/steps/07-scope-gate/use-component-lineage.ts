import { useEffect, useMemo, useState } from 'react';
import {
  getPipelineDbPath,
  openComponentTreeReader,
  type ComponentTree,
  type ComponentTreeReader,
} from '@contentful/experience-design-system-backend-pipeline';

export type LineageRead = { ok: true; tree: ComponentTree } | { ok: false; message: string };

type Reader = { sessionId: string } & ({ ok: true; reader: ComponentTreeReader } | { ok: false; message: string });

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function useComponentLineage(
  sessionId: string,
  componentId: string | undefined,
  open: boolean,
): LineageRead | undefined {
  const [reader, setReader] = useState<Reader>();

  useEffect(() => {
    if (!open) return;
    let opened: ComponentTreeReader | undefined;
    try {
      opened = openComponentTreeReader(getPipelineDbPath(), sessionId);
      setReader({ sessionId, ok: true, reader: opened });
    } catch (error) {
      setReader({ sessionId, ok: false, message: message(error) });
    }
    return () => {
      opened?.close();
      setReader(undefined);
    };
  }, [open, sessionId]);

  return useMemo(() => {
    if (!open || !reader || reader.sessionId !== sessionId || componentId === undefined) return undefined;
    if (!reader.ok) return { ok: false, message: reader.message };
    try {
      return { ok: true, tree: reader.reader.tree(componentId) };
    } catch (error) {
      return { ok: false, message: message(error) };
    }
  }, [open, reader, sessionId, componentId]);
}
