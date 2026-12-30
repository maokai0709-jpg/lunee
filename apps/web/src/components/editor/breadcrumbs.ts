import { LSPPlugin } from "@codemirror/lsp-client";
import type { EditorView } from "@codemirror/view";

export interface OutlineSymbol {
  name: string;
  detail?: string;
  kind: number;
  line: number;
  col: number;
  endLine: number;
  depth: number;
}

interface RawDocumentSymbol {
  name?: string;
  detail?: string;
  kind?: number;
  range?: { start?: { line?: number; character?: number }; end?: { line?: number } };
  selectionRange?: { start?: { line?: number; character?: number } };
  location?: { range?: { start?: { line?: number; character?: number }; end?: { line?: number } } };
  children?: RawDocumentSymbol[];
}

export function flattenDocumentSymbols(raw: unknown): OutlineSymbol[] {
  if (!Array.isArray(raw)) return [];
  const out: OutlineSymbol[] = [];
  const visit = (list: RawDocumentSymbol[], depth: number) => {
    for (const item of list) {
      if (!item || typeof item.name !== "string" || !item.name.trim()) continue;
      const start = item.selectionRange?.start ?? item.range?.start ?? item.location?.range?.start;
      const end = item.range?.end ?? item.location?.range?.end;
      const line = (start?.line ?? 0) + 1;
      const col = (start?.character ?? 0) + 1;
      const endLine = Math.max(line, (end?.line ?? start?.line ?? 0) + 1);
      out.push({
        name: item.name,
        detail: item.detail,
        kind: typeof item.kind === "number" ? item.kind : 12,
        line,
        col,
        endLine,
        depth,
      });
      if (Array.isArray(item.children) && item.children.length > 0 && depth < 6) {
        visit(item.children, depth + 1);
      }
    }
  };
  visit(raw as RawDocumentSymbol[], 0);
  return out;
}

export function breadcrumbPathAtLine(symbols: OutlineSymbol[], line: number): OutlineSymbol[] {
  const containing = symbols.filter((s) => line >= s.line && line <= s.endLine);
  if (containing.length === 0) return [];
  const byDepth = new Map<number, OutlineSymbol>();
  for (const sym of containing) {
    const prev = byDepth.get(sym.depth);
    if (!prev || sym.endLine - sym.line <= prev.endLine - prev.line) {
      byDepth.set(sym.depth, sym);
    }
  }
  return [...byDepth.entries()].sort((a, b) => a[0] - b[0]).map(([, sym]) => sym);
}

const OUTLINE_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|type|enum|struct|trait|record|object|protocol)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][\w]*)/,
  /^\s*impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:]*\s+for\s+)?([A-Za-z_][\w:]*)/,
  /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)/,
  /^\s*func\s+(?:\([^)]*\)\s+)?([A-Za-z_][\w]*)/,
  /^\s*(?:public|private|protected|internal|static|final|override|suspend|open|\s)*\s*(?:fun|func)\s+([A-Za-z_][\w]*)/,
];

export function fallbackOutlineSymbols(text: string): OutlineSymbol[] {
  const lines = text.split(/\r?\n/);
  const found: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i]!;
    for (const re of OUTLINE_PATTERNS) {
      const m = re.exec(lineText);
      if (m?.[1]) {
        const col = lineText.indexOf(m[1]) + 1;
        found.push({
          name: m[1],
          kind: 12,
          line: i + 1,
          col: Math.max(1, col),
          endLine: lines.length,
          depth: 0,
        });
        break;
      }
    }
    if (found.length >= 250) break;
  }
  for (let i = 0; i < found.length; i++) {
    found[i]!.endLine = i + 1 < found.length ? Math.max(found[i]!.line, found[i + 1]!.line - 1) : lines.length;
  }
  return found;
}

export async function fetchDocumentSymbols(view: EditorView): Promise<OutlineSymbol[]> {
  const plugin = LSPPlugin.get(view);
  if (plugin && plugin.client.serverCapabilities?.documentSymbolProvider) {
    try {
      plugin.client.sync();
      const res = await plugin.client.request("textDocument/documentSymbol", {
        textDocument: { uri: plugin.uri },
      });
      const parsed = flattenDocumentSymbols(res);
      if (parsed.length > 0) return parsed;
    } catch {
      // Fall back to lightweight regex outline when LSP symbol lookup fails.
    }
  }
  return fallbackOutlineSymbols(view.state.doc.toString());
}

export interface WorkspaceSymbolItem {
  name: string;
  containerName?: string;
  uri: string;
  line: number;
  col: number;
}

export async function fetchWorkspaceSymbols(view: EditorView, query: string): Promise<WorkspaceSymbolItem[]> {
  const plugin = LSPPlugin.get(view);
  if (!plugin || !plugin.client.serverCapabilities?.workspaceSymbolProvider) return [];
  try {
    const res = await plugin.client.request("workspace/symbol", { query });
    if (!Array.isArray(res)) return [];
    const out: WorkspaceSymbolItem[] = [];
    for (const raw of res) {
      const item = raw as {
        name?: string;
        containerName?: string;
        location?: { uri?: string; range?: { start?: { line?: number; character?: number } } };
      };
      if (!item?.name || !item.location?.uri) continue;
      out.push({
        name: item.name,
        containerName: item.containerName,
        uri: item.location.uri,
        line: (item.location.range?.start?.line ?? 0) + 1,
        col: (item.location.range?.start?.character ?? 0) + 1,
      });
      if (out.length >= 60) break;
    }
    return out;
  } catch {
    return [];
  }
}
