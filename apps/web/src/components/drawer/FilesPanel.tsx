import {
  AtSignIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FileIcon,
  FilePlus2Icon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  Trash2Icon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { client } from "~/api/client";
import type { WorkspaceDirEntry } from "~/api/types";
import { useT } from "~/i18n";
import { saveBlob } from "~/lib/download";
import { formatBytes } from "~/lib/format";
import { cn, copyText } from "~/lib/utils";
import { getTabGroups } from "~/state/prefs";
import { findGroupRoot } from "~/state/tabGroups";
import { actions, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { mentionComposerPath } from "../chat/Composer";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle, Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger, Tip } from "../ui/overlay";
import { Spinner } from "../ui/primitives";

type SortKey = "name" | "modified" | "size";

interface FilesPanelSnapshot {
  showHidden: boolean;
  sort: SortKey;
  dirs: Record<string, WorkspaceDirEntry[]>;
  expanded: Record<string, boolean>;
  selected: string | null;
  scrollTop: number;
}

const MAX_FILES_CACHE = 20;
const filesPanelCache = new Map<string, FilesPanelSnapshot>();

function saveFilesSnapshot(cwd: string, snap: FilesPanelSnapshot) {
  if (filesPanelCache.has(cwd)) filesPanelCache.delete(cwd);
  filesPanelCache.set(cwd, snap);
  while (filesPanelCache.size > MAX_FILES_CACHE) {
    const oldest = filesPanelCache.keys().next().value;
    if (oldest !== undefined) filesPanelCache.delete(oldest);
    else break;
  }
}

const GIT_STATUS_PRIORITY: Record<string, number> = {
  deleted: 3,
  modified: 2,
  renamed: 2,
  other: 2,
  added: 1,
  untracked: 1,
};

function gitStatusColor(status: string): string {
  if (status === "deleted") return "text-rose-600 dark:text-rose-400";
  if (status === "added" || status === "untracked") return "text-emerald-600 dark:text-emerald-400";
  return "text-amber-600 dark:text-amber-400";
}

function gitStatusDotColor(status: string): string {
  if (status === "deleted") return "bg-rose-500";
  if (status === "added" || status === "untracked") return "bg-emerald-500";
  return "bg-amber-500";
}

function gitStatusBadge(status: string): string {
  if (status === "untracked") return "U";
  if (status === "added") return "A";
  if (status === "deleted") return "D";
  if (status === "renamed") return "R";
  return "M";
}

function relativeToCwd(filePath: string, repoRoot: string | null, cwd: string): string | null {
  const normFile = filePath.replace(/\\/g, "/");
  if (!repoRoot) return normFile;
  const normRoot = repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normRoot.toLowerCase() === normCwd.toLowerCase()) return normFile;
  const abs = `${normRoot}/${normFile}`;
  if (abs.toLowerCase().startsWith(`${normCwd.toLowerCase()}/`)) {
    return abs.slice(normCwd.length + 1);
  }
  return null;
}

function sortEntries(entries: WorkspaceDirEntry[], sort: SortKey): WorkspaceDirEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (sort === "size") return b.sizeBytes - a.sizeBytes || a.name.localeCompare(b.name);
    if (sort === "modified") return (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0) || a.name.localeCompare(b.name);
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
}

function parentDir(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? "" : path.slice(0, idx);
}

export function FilesPanel({ threadId, cwd }: { threadId: string; cwd: string | null }) {
  const t = useT();
  const summary = useStore((s) => s.threads[threadId] ?? s.open[threadId]?.summary);
  const canMention = !!summary?.resumable;
  const gitStatus = useStore((s) => (cwd ? s.gitStatus[cwd] : undefined));
  const initialSnap = cwd ? filesPanelCache.get(cwd) : undefined;
  const [showHidden, setShowHidden] = useState(() => initialSnap?.showHidden ?? false);
  const [sort, setSort] = useState<SortKey>(() => initialSnap?.sort ?? "name");
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<string[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [dirs, setDirs] = useState<Record<string, WorkspaceDirEntry[]>>(() => initialSnap?.dirs ?? {});
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => initialSnap?.expanded ?? {});
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [creating, setCreating] = useState<{ parent: string; isDir: boolean; value: string } | null>(null);
  const [renaming, setRenaming] = useState<{ entry: WorkspaceDirEntry; value: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<WorkspaceDirEntry | null>(null);
  const [confirmRevert, setConfirmRevert] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(() => initialSnap?.selected ?? null);
  const seqRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const prevCwdRef = useRef(cwd);
  const prevHiddenRef = useRef(initialSnap?.showHidden ?? false);
  const scrollTopRef = useRef(initialSnap?.scrollTop ?? 0);

  const { dirtyPaths, fileStatusMap, dirStatusMap } = useMemo(() => {
    const dirty = new Set<string>();
    const files = new Map<string, string>();
    const folders = new Map<string, string>();
    if (cwd && gitStatus?.files) {
      for (const f of gitStatus.files) {
        const rel = relativeToCwd(f.path, gitStatus.root, cwd);
        if (!rel) continue;
        dirty.add(rel);
        const status = f.status || "modified";
        files.set(rel, status);
        const prio = GIT_STATUS_PRIORITY[status] ?? 2;
        let dir = parentDir(rel);
        while (dir) {
          const cur = folders.get(dir);
          if (!cur || prio > (GIT_STATUS_PRIORITY[cur] ?? 0)) folders.set(dir, status);
          dir = parentDir(dir);
        }
      }
    }
    return { dirtyPaths: dirty, fileStatusMap: files, dirStatusMap: folders };
  }, [cwd, gitStatus]);

  const loadDir = useCallback(
    async (relPath: string, forceHidden?: boolean) => {
      if (!cwd) return;
      const seq = seqRef.current;
      setLoading((cur) => ({ ...cur, [relPath]: true }));
      try {
        const res = await client().request("workspace.listDir", {
          cwd,
          path: relPath || null,
          showHidden: forceHidden ?? showHidden,
        });
        if (seqRef.current !== seq) return;
        setDirs((cur) => ({ ...cur, [relPath]: res.entries }));
      } catch (err) {
        if (seqRef.current === seq) toast.error(errorMessage(err));
      } finally {
        if (seqRef.current === seq) setLoading((cur) => ({ ...cur, [relPath]: false }));
      }
    },
    [cwd, showHidden],
  );

  const refreshAll = useCallback(() => {
    if (!cwd) return;
    seqRef.current += 1;
    const openKeys = ["", ...Object.keys(expanded).filter((k) => expanded[k])];
    setDirs({});
    for (const k of openKeys) void loadDir(k);
    void actions.refreshGitStatus(cwd);
  }, [cwd, expanded, loadDir]);

  useEffect(() => {
    if (!cwd) return;
    saveFilesSnapshot(cwd, {
      showHidden,
      sort,
      dirs,
      expanded,
      selected,
      scrollTop: scrollTopRef.current,
    });
  }, [cwd, showHidden, sort, dirs, expanded, selected]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && scrollTopRef.current > 0) el.scrollTop = scrollTopRef.current;
  }, []);

  useEffect(() => {
    if (!cwd) return;
    void actions.refreshGitStatus(cwd);
    const cwdChanged = prevCwdRef.current !== cwd;
    const hiddenChanged = prevHiddenRef.current !== showHidden;
    prevCwdRef.current = cwd;
    prevHiddenRef.current = showHidden;

    if (cwdChanged) {
      seqRef.current += 1;
      const cached = filesPanelCache.get(cwd);
      setDirs(cached?.dirs ?? {});
      setExpanded(cached?.expanded ?? {});
      setSelected(cached?.selected ?? null);
      setShowHidden(cached?.showHidden ?? false);
      setSort(cached?.sort ?? "name");
      scrollTopRef.current = cached?.scrollTop ?? 0;
      setSearchResults(null);
      setQuery("");
      if (!cached?.dirs[""]) void loadDir("", cached?.showHidden ?? false);
      return;
    }

    if (hiddenChanged) {
      seqRef.current += 1;
      const openKeys = ["", ...Object.keys(expanded).filter((k) => expanded[k])];
      setDirs({});
      for (const k of openKeys) void loadDir(k, showHidden);
      return;
    }

    if (!dirs[""]) {
      void loadDir("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, showHidden]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!cwd || !trimmed) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      client()
        .request("fs.find", { cwd, query: trimmed, limit: 100 })
        .then((res) => {
          if (!cancelled) setSearchResults(res.paths);
        })
        .catch(() => {
          if (!cancelled) setSearchResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [cwd, query]);

  const toggleDir = (entry: WorkspaceDirEntry) => {
    setSelected(entry.path);
    const next = !expanded[entry.path];
    setExpanded((cur) => ({ ...cur, [entry.path]: next }));
    if (next && !dirs[entry.path]) void loadDir(entry.path);
  };

  const openFile = (relPath: string) => {
    if (!cwd) return;
    setSelected(relPath);
    const state = useStore.getState();
    const route = state.route;
    if (route.view === "editor") {
      actions.openFileInEditorTab(route.tabRoot, route.editorId, route.cwd, relPath);
      return;
    }
    const tabRoot =
      route.view === "terminal"
        ? route.tabRoot
        : route.view === "thread"
          ? findGroupRoot(getTabGroups(), route.threadId)
          : threadId
            ? findGroupRoot(getTabGroups(), threadId)
            : null;
    if (!tabRoot) {
      actions.openPreviewDrawer(cwd, relPath);
      return;
    }
    const existing = state.editorTabs[tabRoot]?.[0];
    if (existing) {
      actions.openFileInEditorTab(tabRoot, existing.id, existing.cwd, relPath);
    } else {
      actions.openNewEditorTab(tabRoot, cwd, relPath);
    }
  };

  const submitCreate = async () => {
    if (!cwd || !creating) return;
    const name = creating.value.trim();
    if (!name) {
      setCreating(null);
      return;
    }
    const path = creating.parent ? `${creating.parent}/${name}` : name;
    try {
      await client().request("workspace.createEntry", { cwd, path, isDir: creating.isDir });
      setCreating(null);
      if (creating.parent) setExpanded((cur) => ({ ...cur, [creating.parent]: true }));
      await loadDir(creating.parent);
      if (!creating.isDir) openFile(path);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const submitRename = async () => {
    if (!cwd || !renaming) return;
    const name = renaming.value.trim();
    if (!name || name === renaming.entry.name) {
      setRenaming(null);
      return;
    }
    const parent = parentDir(renaming.entry.path);
    const to = parent ? `${parent}/${name}` : name;
    try {
      await client().request("workspace.renameEntry", { cwd, from: renaming.entry.path, to });
      setRenaming(null);
      await loadDir(parent);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const duplicate = async (entry: WorkspaceDirEntry) => {
    if (!cwd) return;
    try {
      await client().request("workspace.duplicateEntry", { cwd, path: entry.path });
      await loadDir(parentDir(entry.path));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const doDelete = async () => {
    if (!cwd || !confirmDelete) return;
    const target = confirmDelete;
    setConfirmDelete(null);
    try {
      await client().request("workspace.deleteEntry", { cwd, path: target.path });
      await loadDir(parentDir(target.path));
      void actions.refreshGitStatus(cwd);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const doRevert = async () => {
    if (!cwd || !confirmRevert) return;
    const path = confirmRevert;
    setConfirmRevert(null);
    try {
      await client().request("workspace.gitDiscard", { cwd, path, all: false });
      await loadDir(parentDir(path));
      void actions.refreshGitStatus(cwd);
      toast.success(t("files.discarded"));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const downloadFile = async (entry: WorkspaceDirEntry) => {
    if (!cwd) return;
    try {
      const res = await client().request("workspace.readFile", { cwd, path: entry.path, workspaceOnly: true });
      if (res.content.kind === "text") {
        saveBlob(entry.name, new Blob([res.content.text], { type: "text/plain;charset=utf-8" }));
      } else if (res.content.kind === "image") {
        const bytes = Uint8Array.from(atob(res.content.base64), (c) => c.charCodeAt(0));
        saveBlob(entry.name, new Blob([bytes], { type: res.content.mimeType }));
      } else {
        toast.error(t("files.downloadUnsupported"));
      }
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const activeParent = () => {
    if (!selected) return "";
    if (expanded[selected] !== undefined) return selected;
    return parentDir(selected);
  };

  const renderEntryMenu = (entry: WorkspaceDirEntry) => {
    const isDirty = dirtyPaths.has(entry.path);
    return (
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              className="size-6 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100"
              aria-label={t("files.moreActions")}
              onClick={(e) => e.stopPropagation()}
            />
          }
        >
          <MoreHorizontalIcon className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end" className="w-44">
          {!entry.isDir ? (
            <MenuItem onClick={() => openFile(entry.path)}>
              <FileIcon />
              {t("files.open")}
            </MenuItem>
          ) : (
            <>
              <MenuItem onClick={() => setCreating({ parent: entry.path, isDir: false, value: "" })}>
                <FilePlus2Icon />
                {t("files.newFile")}
              </MenuItem>
              <MenuItem onClick={() => setCreating({ parent: entry.path, isDir: true, value: "" })}>
                <FolderPlusIcon />
                {t("files.newFolder")}
              </MenuItem>
            </>
          )}
          {canMention ? (
            <MenuItem onClick={() => mentionComposerPath(threadId, entry.path)}>
              <AtSignIcon />
              {t("files.addToChat")}
            </MenuItem>
          ) : null}
          <MenuItem onClick={() => void copyText(`${cwd}/${entry.path}`).then((ok) => ok && toast.success(t("files.pathCopied")))}>
            <CopyIcon />
            {t("files.copyPath")}
          </MenuItem>
          <MenuItem onClick={() => void copyText(entry.path).then((ok) => ok && toast.success(t("files.relPathCopied")))}>
            <CopyIcon />
            {t("files.copyRelPath")}
          </MenuItem>
          {!entry.isDir ? (
            <MenuItem onClick={() => void downloadFile(entry)}>
              <DownloadIcon />
              {t("files.download")}
            </MenuItem>
          ) : null}
          <MenuSeparator />
          <MenuItem onClick={() => setRenaming({ entry, value: entry.name })}>
            <PencilIcon />
            {t("files.rename")}
          </MenuItem>
          <MenuItem onClick={() => void duplicate(entry)}>
            <CopyIcon />
            {t("files.duplicate")}
          </MenuItem>
          {isDirty ? (
            <MenuItem onClick={() => setConfirmRevert(entry.path)}>
              <Undo2Icon />
              {t("files.discard")}
            </MenuItem>
          ) : null}
          <MenuItem className="text-destructive-foreground" onClick={() => setConfirmDelete(entry)}>
            <Trash2Icon />
            {t("common.delete")}
          </MenuItem>
        </MenuPopup>
      </Menu>
    );
  };

  const renderTree = (relPath: string, depth: number): React.ReactNode => {
    const items = sortEntries(dirs[relPath] ?? [], sort);
    const isCreatingHere = creating && creating.parent === relPath;
    return (
      <>
        {isCreatingHere ? (
          <div className="flex h-7 items-center gap-1.5 px-2" style={{ paddingLeft: `${8 + depth * 14}px` }}>
            {creating.isDir ? <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" /> : <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />}
            <input
              autoFocus
              value={creating.value}
              placeholder={creating.isDir ? t("files.folderName") : t("files.fileName")}
              onChange={(e) => setCreating((cur) => (cur ? { ...cur, value: e.target.value } : null))}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submitCreate();
                else if (e.key === "Escape") setCreating(null);
              }}
              onBlur={() => void submitCreate()}
              className="h-6 min-w-0 flex-1 rounded border bg-background px-1.5 text-xs outline-none focus:border-ring"
            />
          </div>
        ) : null}
        {items.map((entry) => {
          const isOpen = !!expanded[entry.path];
          const entryStatus = entry.isDir ? dirStatusMap.get(entry.path) : fileStatusMap.get(entry.path);
          const isRenaming = renaming?.entry.path === entry.path;
          return (
            <div key={entry.path}>
              <div
                role="button"
                tabIndex={0}
                onClick={() => (entry.isDir ? toggleDir(entry) : openFile(entry.path))}
                onKeyDown={(e) => {
                  if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                    e.preventDefault();
                    entry.isDir ? toggleDir(entry) : openFile(entry.path);
                  }
                }}
                style={{ paddingLeft: `${8 + depth * 14}px` }}
                className={cn(
                  "group/row flex h-7 cursor-pointer select-none items-center gap-1.5 rounded-md pe-1 text-xs outline-none hover:bg-accent/60 focus-visible:ring-1 focus-visible:ring-ring",
                  selected === entry.path && "bg-accent/70",
                )}
              >
                {entry.isDir ? (
                  <ChevronRightIcon className={cn("size-3 shrink-0 text-muted-foreground transition-transform", isOpen && "rotate-90")} />
                ) : (
                  <span className="w-3 shrink-0" />
                )}
                {entry.isDir ? (
                  isOpen ? (
                    <FolderOpenIcon className={cn("size-3.5 shrink-0", entryStatus ? gitStatusColor(entryStatus) : "text-muted-foreground")} />
                  ) : (
                    <FolderIcon className={cn("size-3.5 shrink-0", entryStatus ? gitStatusColor(entryStatus) : "text-muted-foreground")} />
                  )
                ) : (
                  <FileIcon className={cn("size-3.5 shrink-0", entryStatus ? gitStatusColor(entryStatus) : "text-muted-foreground")} />
                )}
                {isRenaming ? (
                  <input
                    autoFocus
                    value={renaming.value}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setRenaming((cur) => (cur ? { ...cur, value: e.target.value } : null))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void submitRename();
                      else if (e.key === "Escape") setRenaming(null);
                    }}
                    onBlur={() => void submitRename()}
                    className="h-5 min-w-0 flex-1 rounded border bg-background px-1 text-xs outline-none focus:border-ring"
                  />
                ) : (
                  <span className={cn("min-w-0 flex-1 truncate", entryStatus && gitStatusColor(entryStatus))}>{entry.name}</span>
                )}
                {entryStatus ? (
                  entry.isDir ? (
                    <span className={cn("size-1.5 shrink-0 rounded-full", gitStatusDotColor(entryStatus))} />
                  ) : (
                    <span className={cn("shrink-0 font-mono text-[10px] font-semibold", gitStatusColor(entryStatus))}>
                      {gitStatusBadge(entryStatus)}
                    </span>
                  )
                ) : null}
                {!entry.isDir && sort === "size" ? (
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">{formatBytes(entry.sizeBytes)}</span>
                ) : null}
                {renderEntryMenu(entry)}
              </div>
              {entry.isDir && isOpen ? (
                loading[entry.path] && !dirs[entry.path] ? (
                  <div className="py-1" style={{ paddingLeft: `${26 + depth * 14}px` }}>
                    <Spinner className="size-3 text-muted-foreground" />
                  </div>
                ) : (
                  renderTree(entry.path, depth + 1)
                )
              ) : null}
            </div>
          );
        })}
      </>
    );
  };

  if (!cwd) {
    return <p className="px-4 py-8 text-center text-sm text-muted-foreground">{t("changes.noFolder")}</p>;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b px-2 py-1.5">
        <div className="relative flex min-w-0 flex-1 items-center">
          <SearchIcon className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
          <input
            value={query}
            placeholder={t("files.searchPlaceholder")}
            onChange={(e) => setQuery(e.target.value)}
            className="h-7 w-full rounded-md border bg-muted/40 pl-7 pr-6 text-xs outline-none focus:border-ring"
          />
          {query ? (
            <button type="button" onClick={() => setQuery("")} className="absolute right-1.5 text-muted-foreground hover:text-foreground">
              <XIcon className="size-3" />
            </button>
          ) : null}
        </div>
        <Tip label={t("files.newFile")}>
          <Button size="icon-xs" variant="ghost" aria-label={t("files.newFile")} onClick={() => setCreating({ parent: activeParent(), isDir: false, value: "" })}>
            <FilePlus2Icon className="size-3.5" />
          </Button>
        </Tip>
        <Tip label={t("files.newFolder")}>
          <Button size="icon-xs" variant="ghost" aria-label={t("files.newFolder")} onClick={() => setCreating({ parent: activeParent(), isDir: true, value: "" })}>
            <FolderPlusIcon className="size-3.5" />
          </Button>
        </Tip>
        <Tip label={showHidden ? t("files.hideHidden") : t("files.showHidden")}>
          <Button size="icon-xs" variant="ghost" aria-label={t("files.toggleHidden")} onClick={() => setShowHidden((v) => !v)}>
            {showHidden ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
          </Button>
        </Tip>
        <Menu>
          <Tip label={t("files.sort")}>
            <MenuTrigger render={<Button size="icon-xs" variant="ghost" aria-label={t("files.sort")} />}>
              <RotateCcwIcon className="size-3.5" />
            </MenuTrigger>
          </Tip>
          <MenuPopup align="end" className="w-28">
            <MenuItem onClick={() => setSort("name")}>{sort === "name" ? "✓ " : ""}{t("files.sortName")}</MenuItem>
            <MenuItem onClick={() => setSort("modified")}>{sort === "modified" ? "✓ " : ""}{t("files.sortModified")}</MenuItem>
            <MenuItem onClick={() => setSort("size")}>{sort === "size" ? "✓ " : ""}{t("files.sortSize")}</MenuItem>
          </MenuPopup>
        </Menu>
        <Tip label={t("changes.refresh")}>
          <Button size="icon-xs" variant="ghost" aria-label={t("changes.refresh")} onClick={refreshAll}>
            <RefreshCwIcon className="size-3.5" />
          </Button>
        </Tip>
      </div>
      <div
        ref={scrollRef}
        onScroll={(e) => {
          scrollTopRef.current = e.currentTarget.scrollTop;
          if (cwd) {
            const cur = filesPanelCache.get(cwd);
            if (cur) cur.scrollTop = scrollTopRef.current;
          }
        }}
        className="min-h-0 flex-1 overflow-y-auto p-1.5"
      >
        {query.trim() ? (
          searching ? (
            <div className="flex justify-center py-8">
              <Spinner className="size-4 text-muted-foreground" />
            </div>
          ) : searchResults && searchResults.length > 0 ? (
            searchResults.map((p) => {
              const st = fileStatusMap.get(p);
              return (
                <button
                  key={p}
                  type="button"
                  onClick={() => openFile(p)}
                  className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs hover:bg-accent/60"
                >
                  <FileIcon className={cn("size-3.5 shrink-0", st ? gitStatusColor(st) : "text-muted-foreground")} />
                  <span className={cn("min-w-0 flex-1 truncate font-mono", st && gitStatusColor(st))}>{p}</span>
                  {st ? (
                    <span className={cn("shrink-0 font-mono text-[10px] font-semibold", gitStatusColor(st))}>
                      {gitStatusBadge(st)}
                    </span>
                  ) : null}
                </button>
              );
            })
          ) : (
            <p className="py-8 text-center text-xs text-muted-foreground">{t("files.noMatches")}</p>
          )
        ) : loading[""] && !dirs[""] ? (
          <div className="flex justify-center py-8">
            <Spinner className="size-4 text-muted-foreground" />
          </div>
        ) : (dirs[""]?.length ?? 0) === 0 && !creating ? (
          <p className="py-8 text-center text-xs text-muted-foreground">{t("files.empty")}</p>
        ) : (
          renderTree("", 0)
        )}
      </div>

      <Dialog open={!!confirmDelete} onOpenChange={(o) => !o && setConfirmDelete(null)}>
        <DialogPopup>
          <DialogTitle>{confirmDelete?.isDir ? t("files.deleteFolderTitle") : t("files.deleteFileTitle")}</DialogTitle>
          <DialogDescription>{t("files.deleteBody", { path: confirmDelete?.path ?? "" })}</DialogDescription>
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setConfirmDelete(null)}>
              {t("common.cancel")}
            </Button>
            <Button size="sm" variant="destructive" onClick={() => void doDelete()}>
              {t("common.delete")}
            </Button>
          </div>
        </DialogPopup>
      </Dialog>

      <Dialog open={!!confirmRevert} onOpenChange={(o) => !o && setConfirmRevert(null)}>
        <DialogPopup>
          <DialogTitle>{t("files.discardTitle")}</DialogTitle>
          <DialogDescription>{t("files.discardBody", { path: confirmRevert ?? "" })}</DialogDescription>
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setConfirmRevert(null)}>
              {t("common.cancel")}
            </Button>
            <Button size="sm" variant="destructive" onClick={() => void doRevert()}>
              {t("files.discardAction")}
            </Button>
          </div>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
