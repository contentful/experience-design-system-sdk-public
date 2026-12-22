import { useEffect, useMemo, useState } from 'react';
import {
  getPipelineDbPath,
  SessionEvidenceReader,
  type ComponentTree,
} from '@contentful/experience-design-system-backend-pipeline';

export type LineageRead = { ok: true; tree: ComponentTree } | { ok: false; message: string };

type Reader = { ok: true; reader: SessionEvidenceReader } | { ok: false; message: string };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function useComponentLineage(
  sessionId: string,
  componentId: string | undefined,
  open: boolean,
): LineageRead | undefined {
  const [reader, setReader] = useState<Reader>();

  useEffect(() => {
    if (!open) return;
    let opened: SessionEvidenceReader | undefined;
    try {
      opened = SessionEvidenceReader.open(getPipelineDbPath(), sessionId);
      setReader({ ok: true, reader: opened });
    } catch (error) {
      setReader({ ok: false, message: message(error) });
    }
    return () => {
      opened?.close();
      setReader(undefined);
    };
  }, [open, sessionId]);

  return useMemo(() => {
    if (!open || !reader || componentId === undefined) return undefined;
    if (!reader.ok) return reader;
    try {
      return { ok: true, tree: reader.reader.tree(componentId, 'both', undefined) };
    } catch (error) {
      return { ok: false, message: message(error) };
    }
  }, [open, reader, componentId]);
}
