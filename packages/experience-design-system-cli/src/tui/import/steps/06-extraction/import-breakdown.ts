import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import type { RawComponentDefinition } from '@contentful/experience-design-system-backend-pipeline';

export interface ImportBreakdown {
  files: { count: number; bytes: number; unreadable: number; by_extension: Record<string, Bucket> };
  components: {
    count: number;
    source_chars: number;
    props: number;
    slots: number;
    max_props: number;
    by_framework: Record<string, number>;
    props_by_category: Record<string, number>;
    props_by_type: Record<string, number>;
  };
  space?: { file_bytes: number; components: number; tokens: number; tokens_by_type: Record<string, number> };
}

interface Bucket {
  files: number;
  bytes: number;
}

const add = (counts: Record<string, number>, key: string, by = 1): void => {
  counts[key] = (counts[key] ?? 0) + by;
};

const isQuote = (char: string | undefined): char is string => char === '"' || char === "'" || char === '`';

/**
 * True for `'a' | "b" | \`c\``: nothing but quoted literals joined by `|`. It scans once instead of using a regex, because
 * a regex with nested `.*` backtracks exponentially on a union that does not match as a whole, such as thirty literals
 * followed by `| undefined`, and that froze the import at 100% CPU.
 */
function isLiteralUnion(type: string): boolean {
  let i = 0;
  const skipSpaces = (): void => {
    while (i < type.length && /\s/.test(type[i]!)) i += 1;
  };
  for (;;) {
    skipSpaces();
    const quote = type[i];
    if (!isQuote(quote)) return false;
    i += 1;
    while (i < type.length && type[i] !== quote) i += type[i] === '\\' ? 2 : 1;
    if (i >= type.length) return false;
    i += 1;
    skipSpaces();
    if (i === type.length) return true;
    if (type[i] !== '|') return false;
    i += 1;
  }
}

function propKind(type: string): string {
  const t = type.trim();
  if (/=>/.test(t)) return 'function';
  if (/ReactNode|ReactElement|JSX\.Element|Snippet|TemplateRef/.test(t)) return 'node';
  if (isLiteralUnion(t)) return 'literal union';
  if (/^(string|number|boolean)$/.test(t)) return t;
  if (/\[\]$|^Array</.test(t)) return 'array';
  if (/^\{|^Record</.test(t)) return 'object';
  return 'other';
}

async function readSpace(path: string): Promise<ImportBreakdown['space']> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as { components?: unknown[]; tokens?: Array<{ type?: string }> };
    const tokens = parsed.tokens ?? [];
    const tokensByType: Record<string, number> = {};
    for (const token of tokens) add(tokensByType, token.type ?? 'unknown');
    return {
      file_bytes: Buffer.byteLength(raw),
      components: parsed.components?.length ?? 0,
      tokens: tokens.length,
      tokens_by_type: tokensByType,
    };
  } catch {
    return undefined;
  }
}

export async function readImportBreakdown({
  filePaths,
  components,
  existingEntitiesPath,
}: {
  filePaths: string[];
  components: RawComponentDefinition[];
  existingEntitiesPath: string | null;
}): Promise<ImportBreakdown> {
  const sizes = await Promise.all(
    filePaths.map((path) =>
      stat(path).then(
        (s) => s.size,
        () => null,
      ),
    ),
  );
  const byExtension: Record<string, Bucket> = {};
  filePaths.forEach((path, i) => {
    const bucket = (byExtension[extname(path).toLowerCase() || '(none)'] ??= { files: 0, bytes: 0 });
    bucket.files += 1;
    bucket.bytes += sizes[i] ?? 0;
  });

  const byFramework: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  const byType: Record<string, number> = {};
  let props = 0;
  let slots = 0;
  let maxProps = 0;
  let sourceChars = 0;
  for (const component of components) {
    const componentProps = component.props ?? [];
    add(byFramework, component.framework ?? 'unknown');
    props += componentProps.length;
    slots += component.slots?.length ?? 0;
    maxProps = Math.max(maxProps, componentProps.length);
    sourceChars += component.source?.length ?? 0;
    for (const prop of componentProps) {
      add(byCategory, prop.category ?? 'none');
      add(byType, propKind(prop.type ?? ''));
    }
  }

  const space = existingEntitiesPath ? await readSpace(existingEntitiesPath) : undefined;
  return {
    files: {
      count: filePaths.length,
      bytes: sizes.reduce<number>((sum, size) => sum + (size ?? 0), 0),
      unreadable: sizes.filter((size) => size === null).length,
      by_extension: byExtension,
    },
    components: {
      count: components.length,
      source_chars: sourceChars,
      props,
      slots,
      max_props: maxProps,
      by_framework: byFramework,
      props_by_category: byCategory,
      props_by_type: byType,
    },
    ...(space ? { space } : {}),
  };
}
