import { FileTextIcon, HashIcon, SearchIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { client } from "~/api/client";
import { useT } from "~/i18n";
import { basename } from "~/lib/format";
import { cn } from "~/lib/utils";
import { fileUriToRelativePath } from "./languages";
import type { OutlineSymbol, WorkspaceSymbolItem } from "./breadcrumbs";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "dist-mock",
  "build",
  ".next",
  ".turbo",
  "__pycache__",
  ".venv",
  "venv",
  ".gradle",
]);

const MAX_DIRS = 250;
const MAX_FILES = 2000;
const FILE_CACHE_TTL_MS = 30_000;

const fileCache = new Map<string, { files: string[]; fetchedAt: number }>();

async function listWorkspaceFiles(cwd: string): Promise<string[]> {
  const cached = fileCache.get(cwd);
  if (cached && Date.now() - cached.fetchedAt < FILE_CACHE_TTL_MS) return cached.files;
  const queue: string[] = [""];
  const files: string[] = [];
  let visited = 0;
  while (queue.length > 0 && visited < MAX_DIRS && files.length < MAX_FILES) {
    const dir = queue.shift()!;
    visited += 1;
    try {
      const res = await client().request("workspace.listDir", { cwd, path: dir, showHidden: false });
      for (const entry of res.entries) {
        if (entry.isDir) {
          if (!SKIP_DIRS.has(entry.name) && queue.length < MAX_DIRS) queue.push(entry.path);
        } else {
          files.push(entry.path);
          if (files.length >= MAX_FILES) break;
        }
      }
    } catch {
      // Skip unreadable directories.
    }
  }
  fileCache.set(cwd, { files, fetchedAt: Date.now() });
  return files;
}

function scoreMatch(candidate: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const lower = candidate.toLowerCase();
  const base = basename(lower);
  if (base === q) return 1000;
  if (base.startsWith(q)) return 600 - base.length;
  const baseIdx = base.indexOf(q);
  if (baseIdx >= 0) return 400 - baseIdx - base.length * 0.1;
  const idx = lower.indexOf(q);
  if (idx >= 0) return 200 - idx - lower.length * 0.05;
  let qi = 0;
  for (let i = 0; i < lower.length && qi < q.length; i++) {
    if (lower[i] === q[qi]) qi += 1;
  }
  return qi === q.length ? 50 - lower.length * 0.02 : 0;
}

type QuickItem =
  | { kind: "file"; key: string; label: string; detail: string; path: string }
  | { kind: "symbol"; key: string; label: string; detail: string; line: number; col: number; path?: string };

export function QuickOpenOverlay({
  cwd,
  openPaths,
  activePath,
  fileSymbols,
  queryWorkspaceSymbols,
  onOpenFile,
  onClose,
}: {
  cwd: string;
  openPaths: string[];
  activePath: string | null;
  fileSymbols: OutlineSymbol[];
  queryWorkspaceSymbols: (query: string) => Promise<WorkspaceSymbolItem[]>;
  onOpenFile: (relPath: string, line?: number, col?: number) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [allFiles, setAllFiles] = useState<string[]>(() => fileCache.get(cwd)?.files ?? openPaths);
  const [loading, setLoading] = useState(false);
  const [wsSymbols, setWsSymbols] = useState<WorkspaceSymbolItem[]>([]);
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    let alive = true;
    setLoading(true);
    void listWorkspaceFiles(cwd)
      .then((list) => {
        if (alive) setAllFiles(list.length > 0 ? list : openPaths);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [cwd, openPaths]);

  const mode: "files" | "docSymbols" | "wsSymbols" = query.startsWith("@")
    ? "docSymbols"
    : query.startsWith("#")
      ? "wsSymbols"
      : "files";
  const term = mode === "files" ? query : query.slice(1).trim();

  useEffect(() => {
    if (mode !== "wsSymbols") return;
    let alive = true;
    const timer = window.setTimeout(() => {
      void queryWorkspaceSymbols(term).then((res) => {
        if (alive) setWsSymbols(res);
      });
    }, 180);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [mode, term, queryWorkspaceSymbols]);

  const items = useMemo<QuickItem[]>(() => {
    if (mode === "docSymbols") {
      return fileSymbols
        .map((sym) => ({ sym, score: scoreMatch(sym.name, term) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.sym.line - b.sym.line)
        .slice(0, 60)
        .map(({ sym }, i) => ({
          kind: "symbol",
          key: `ds-${i}-${sym.name}-${sym.line}`,
          label: sym.name,
          detail: sym.detail ? `${sym.detail} · :${sym.line}` : `:${sym.line}`,
          line: sym.line,
          col: sym.col,
        }));
    }
    if (mode === "wsSymbols") {
      return wsSymbols.slice(0, 60).map((sym, i) => {
        const rel = fileUriToRelativePath(sym.uri, cwd) ?? sym.uri;
        return {
          kind: "symbol",
          key: `ws-${i}-${sym.name}-${rel}-${sym.line}`,
          label: sym.name,
          detail: `${rel}:${sym.line}`,
          line: sym.line,
          col: sym.col,
          path: rel,
        };
      });
    }
    const merged = new Set([...openPaths, ...allFiles]);
    return [...merged]
      .map((path) => ({ path, score: scoreMatch(path, term) + (openPaths.includes(path) ? 5 : 0) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
      .slice(0, 60)
      .map(({ path }) => ({
        kind: "file",
        key: `f-${path}`,
        label: basename(path) || path,
        detail: path,
        path,
      }));
  }, [mode, term, fileSymbols, wsSymbols, allFiles, openPaths, cwd]);

  const activeIdx = Math.min(selected, Math.max(0, items.length - 1));

  const runItem = (item: QuickItem) => {
    onClose();
    if (item.kind === "file") {
      onOpenFile(item.path);
    } else if (item.path) {
      onOpenFile(item.path, item.line, item.col);
    } else {
      const active = activePath ?? openPaths[0];
      if (active) onOpenFile(active, item.line, item.col);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/20 pt-[12vh] backdrop-blur-[1px]"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-label={t("editor.quickOpen")}
        className="w-[min(560px,92vw)] overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelected((i) => Math.min(Math.max(0, items.length - 1), i + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelected((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter" && items[activeIdx]) {
                e.preventDefault();
                runItem(items[activeIdx]!);
              }
            }}
            placeholder={t("editor.quickOpenPlaceholder")}
            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
          <div className="flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
            <button
              type="button"
              onClick={() => setQuery("")}
              className={cn("cursor-pointer rounded px-1.5 py-0.5", mode === "files" && "bg-accent text-foreground")}
            >
              {t("editor.quickOpenFiles")}
            </button>
            <button
              type="button"
              onClick={() => setQuery("@")}
              className={cn("cursor-pointer rounded px-1.5 py-0.5", mode === "docSymbols" && "bg-accent text-foreground")}
            >
              @
            </button>
            <button
              type="button"
              onClick={() => setQuery("#")}
              className={cn("cursor-pointer rounded px-1.5 py-0.5", mode === "wsSymbols" && "bg-accent text-foreground")}
            >
              #
            </button>
          </div>
        </div>
        <div className="max-h-[48vh] overflow-y-auto p-1">
          {items.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">
              {loading && mode === "files" ? "…" : t("editor.quickOpenEmpty")}
            </div>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.key}
                type="button"
                onMouseEnter={() => setSelected(idx)}
                onClick={() => runItem(item)}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs",
                  idx === activeIdx ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50",
                )}
              >
                {item.kind === "file" ? (
                  <FileTextIcon className="size-3.5 shrink-0 opacity-70" />
                ) : (
                  <HashIcon className="size-3.5 shrink-0 opacity-70" />
                )}
                <span className="truncate font-medium text-foreground">{item.label}</span>
                <span className="ms-auto max-w-[55%] truncate font-mono text-[10px] text-muted-foreground">{item.detail}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
