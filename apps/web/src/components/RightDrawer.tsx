import {
  ArrowLeftIcon,
  CornerDownRightIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  FolderTreeIcon,
  GitBranchIcon,
  Maximize2Icon,
  Minimize2Icon,
  PlusIcon,
  SquarePenIcon,
  TerminalSquareIcon,
  XIcon,
} from "lucide-react";
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { RpcFailure } from "~/api/protocol";
import { useT } from "~/i18n";
import { useDesktopChrome } from "~/lib/desktopChrome";
import { basename, relativeTime } from "~/lib/format";
import { cn } from "~/lib/utils";
import { DRAWER_MIN, clampDrawerWidth, setDrawerWidth, usePrefs } from "~/state/prefs";
import { actions, useStore } from "~/state/store";
import { AgentIcon } from "./AgentIcon";
import { ChildOutcome, callOfChild } from "./chat/ChildOutcome";
import { Timeline } from "./chat/Timeline";
import { ChangesPanel } from "./drawer/ChangesPanel";
import { DrawerHeader } from "./drawer/DrawerHeader";
import { EmbeddedAgentPanel } from "./drawer/EmbeddedAgentPanel";
import { FilesPanel } from "./drawer/FilesPanel";
import { PreviewPanel } from "./drawer/PreviewPanel";
const TerminalPanel = lazy(() => import("./drawer/TerminalPanel").then((m) => ({ default: m.TerminalPanel })));
import { useMediaQuery, useNow } from "./hooks";
import { RawLogPanel } from "./RawLogPanel";
import { Button } from "./ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger, Tip } from "./ui/overlay";
import { Spinner } from "./ui/primitives";

const MAX_VIEWPORT_SHARE = 0.72;
const MAX_AUTO_RETRIES = 2;

function maxWidth() {
  return Math.max(DRAWER_MIN, Math.floor(window.innerWidth * MAX_VIEWPORT_SHARE));
}

type DockKind = "files" | "changes" | "terminal" | "preview" | "side";

interface DockTabItem {
  key: string;
  kind: DockKind;
  label?: string;
  cwd?: string;
  path?: string;
  line?: number;
}

const DEFAULT_DOCK_TABS: DockTabItem[] = [{ key: "files", kind: "files" }];

function dockTabIcon(kind: DockKind) {
  if (kind === "files") return FolderTreeIcon;
  if (kind === "changes") return GitBranchIcon;
  if (kind === "terminal") return TerminalSquareIcon;
  if (kind === "side") return SquarePenIcon;
  return FileCode2Icon;
}

/** The right-side multi-tab workspace dock. */
export function RightDrawer({ threadId }: { threadId: string }) {
  const drawer = useStore((s) => s.rightDrawer);
  const summary = useStore((s) => s.threads[threadId] ?? s.open[threadId]?.summary);
  const cwd = summary?.cwd ?? null;
  const saved = usePrefs((s) => s.drawerWidth);
  const desktop = useMediaQuery("(min-width: 48rem)");
  const isWinCustom = useDesktopChrome().chrome === "custom";
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [maximized, setMaximized] = useState(false);
  const [dockTabs, setDockTabs] = useState<DockTabItem[]>(DEFAULT_DOCK_TABS);
  const [activeKey, setActiveKey] = useState<string>("files");
  const [visitedTerminals, setVisitedTerminals] = useState<Record<string, boolean>>({});
  const dockTabsRef = useRef(dockTabs);
  dockTabsRef.current = dockTabs;
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;
  const nextTermNum = useRef(1);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window === "undefined" ? 1280 : window.innerWidth));
  const t = useT();

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize, { passive: true });
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!drawer) return;
    if (drawer.kind === "preview") {
      const key = `preview:${drawer.cwd}\n${drawer.path}`;
      const prev = dockTabsRef.current;
      const exists = prev.find((tab) => tab.key === key);
      if (!exists) {
        const next: DockTabItem[] = [
          ...prev,
          {
            key,
            kind: "preview",
            label: basename(drawer.path) || drawer.path,
            cwd: drawer.cwd,
            path: drawer.path,
            line: drawer.line,
          },
        ];
        dockTabsRef.current = next;
        setDockTabs(next);
      } else if (exists.line !== drawer.line) {
        const next = prev.map((tab) => (tab.key === key ? { ...tab, line: drawer.line } : tab));
        dockTabsRef.current = next;
        setDockTabs(next);
      }
      activeKeyRef.current = key;
      setActiveKey(key);
      return;
    }
    if (drawer.kind === "files" || drawer.kind === "changes" || drawer.kind === "side") {
      const kind = drawer.kind;
      const prev = dockTabsRef.current;
      if (!prev.some((tab) => tab.kind === kind)) {
        const next: DockTabItem[] = [...prev, { key: kind, kind }];
        dockTabsRef.current = next;
        setDockTabs(next);
      }
      activeKeyRef.current = kind;
      setActiveKey(kind);
      return;
    }
    if (drawer.kind === "terminal") {
      const prev = dockTabsRef.current;
      const curKey = activeKeyRef.current;
      let targetKey: string;
      if (prev.some((tab) => tab.key === curKey && tab.kind === "terminal")) {
        targetKey = curKey;
      } else {
        const existing = [...prev].reverse().find((tab) => tab.kind === "terminal");
        if (existing) {
          targetKey = existing.key;
        } else {
          const n = nextTermNum.current++;
          targetKey = `terminal:${n}`;
          const next: DockTabItem[] = [...prev, { key: targetKey, kind: "terminal", label: `${t("drawer.tab.terminal")} ${n}` }];
          dockTabsRef.current = next;
          setDockTabs(next);
        }
      }
      activeKeyRef.current = targetKey;
      setActiveKey(targetKey);
      setVisitedTerminals((seen) => (seen[targetKey] ? seen : { ...seen, [targetKey]: true }));
    }
  }, [drawer, t]);

  if (!drawer) return null;

  const isDockKind =
    drawer.kind === "changes" ||
    drawer.kind === "files" ||
    drawer.kind === "terminal" ||
    drawer.kind === "preview" ||
    drawer.kind === "side";

  const clampedMax = Math.max(DRAWER_MIN, Math.floor(viewportWidth * MAX_VIEWPORT_SHARE));
  const width = maximized ? Math.floor(viewportWidth * 0.85) : Math.min(dragWidth ?? saved, clampedMax);
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || maximized) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, width };
    setDragWidth(width);
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start) return;
    setDragWidth(Math.min(maxWidth(), clampDrawerWidth(start.width + start.x - event.clientX)));
  };
  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
    if (dragWidth !== null) setDrawerWidth(dragWidth);
    setDragWidth(null);
  };

  const tabLabel = (tab: DockTabItem) => {
    if (tab.label) return tab.label;
    if (tab.kind === "files") return t("drawer.tab.files");
    if (tab.kind === "changes") return t("drawer.tab.changes");
    if (tab.kind === "side") return t("drawer.tab.agent");
    return t("drawer.tab.terminal");
  };

  const activateTab = (tab: DockTabItem) => {
    activeKeyRef.current = tab.key;
    setActiveKey(tab.key);
    if (tab.kind === "terminal") {
      setVisitedTerminals((seen) => (seen[tab.key] ? seen : { ...seen, [tab.key]: true }));
    }
    if (tab.kind === "changes") actions.openChangesDrawer();
    else if (tab.kind === "files") actions.openFilesDrawer();
    else if (tab.kind === "side") actions.openSideDrawer();
    else if (tab.kind === "terminal") actions.openTerminalDrawer();
    else if (tab.cwd && tab.path) actions.openPreviewDrawer(tab.cwd, tab.path, tab.line);
  };

  const addDockTab = (kind: "side" | "changes" | "terminal") => {
    const cur = dockTabsRef.current;
    if (kind === "terminal") {
      const n = nextTermNum.current++;
      const hasTerm = cur.some((tab) => tab.kind === "terminal");
      const key = `terminal:${n}`;
      const label = hasTerm ? `${t("drawer.tab.terminal")} ${n}` : t("drawer.tab.terminal");
      const next: DockTabItem[] = [...cur, { key, kind: "terminal", label }];
      dockTabsRef.current = next;
      activeKeyRef.current = key;
      setDockTabs(next);
      setActiveKey(key);
      setVisitedTerminals((seen) => ({ ...seen, [key]: true }));
      actions.openTerminalDrawer();
      return;
    }
    const existing = cur.find((tab) => tab.kind === kind);
    if (existing) {
      activateTab(existing);
      return;
    }
    const created: DockTabItem = { key: kind, kind };
    const next: DockTabItem[] = [...cur, created];
    dockTabsRef.current = next;
    activeKeyRef.current = kind;
    setDockTabs(next);
    setActiveKey(kind);
    if (kind === "changes") actions.openChangesDrawer();
    else actions.openSideDrawer();
  };

  const closeDockTab = (tabKey: string) => {
    const cur = dockTabsRef.current;
    const idx = cur.findIndex((tab) => tab.key === tabKey);
    if (idx === -1) return;
    if (cur[idx]?.kind === "files") return;
    const nextTabs = cur.filter((tab) => tab.key !== tabKey);
    setVisitedTerminals((seen) => {
      if (!seen[tabKey]) return seen;
      const copy = { ...seen };
      delete copy[tabKey];
      return copy;
    });
    if (nextTabs.length === 0) {
      actions.closeDrawer();
      return;
    }
    dockTabsRef.current = nextTabs;
    setDockTabs(nextTabs);
    if (activeKeyRef.current === tabKey) {
      const fallback = nextTabs[Math.min(idx, nextTabs.length - 1)]!;
      activateTab(fallback);
    }
  };

  const terminalTabs = dockTabs.filter((tab) => tab.kind === "terminal");
  const currentTab = dockTabs.find((tab) => tab.key === activeKey) ?? dockTabs[0];

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/40 md:hidden" aria-hidden data-no-drag onClick={actions.closeDrawer} />
      {!isWinCustom ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("drawer.resize")}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={() => {
            setMaximized(false);
            setDrawerWidth(480);
          }}
          className="group/resize relative z-20 -mx-2 hidden w-2 shrink-0 cursor-col-resize items-center justify-center md:flex"
        >
          <span
            aria-hidden
            className={cn(
              "h-[calc(100%-3rem)] w-[3px] rounded-full transition-colors group-hover/resize:bg-ring/55",
              dragWidth !== null && "bg-ring/70",
            )}
          />
        </div>
      ) : null}
      <aside
        data-right-drawer={drawer.kind}
        style={desktop ? { width, maxWidth: maximized ? "85vw" : "72vw" } : undefined}
        className={cn(
          "lunee-split-pane fixed inset-y-0 right-0 z-40 flex min-h-0 w-[min(100vw,32rem)] animate-drawer-in flex-col border-l border-foreground/[0.08] bg-popover/85 pt-[env(safe-area-inset-top)] shadow-2xl backdrop-blur-[var(--glass-blur)] saturate-[var(--glass-saturation)] md:relative md:inset-auto md:z-auto md:shrink-0 md:pt-0 dark:border-white/[0.08]",
          dragWidth === null && "md:transition-[width] md:duration-200 md:ease-(--ease-drawer)",
          dragWidth !== null && "select-none",
        )}
      >
        {isDockKind ? (
          <>
            <DrawerHeader className="gap-1 px-2">
              <div role="tablist" className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto no-scrollbar">
                {dockTabs.map((tab) => {
                  const Icon = dockTabIcon(tab.kind);
                  const active = currentTab?.key === tab.key;
                  const label = tabLabel(tab);
                  const closable = tab.kind !== "files";
                  return (
                    <div
                      key={tab.key}
                      role="tab"
                      aria-selected={active}
                      className={cn(
                        "group/tab relative flex h-7 max-w-36 shrink-0 items-center overflow-hidden rounded-full transition-[background-color,color,box-shadow]",
                        active
                          ? "bg-popover text-foreground shadow-[0_1px_3px_rgb(35_25_15/8%),0_0_0_0.5px_rgb(35_25_15/6%)] dark:bg-white/[0.12] dark:shadow-[inset_0_1px_0_rgb(255_255_255/10%),0_1px_3px_rgb(0_0_0/30%)]"
                          : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
                      )}
                    >
                      <button
                        type="button"
                        title={tab.path ?? label}
                        onClick={() => activateTab(tab)}
                        className={cn(
                          "inline-flex h-full min-w-0 cursor-pointer items-center gap-1 px-2 text-xs font-medium outline-none",
                          closable && "group-hover/tab:pe-6 group-focus-within/tab:pe-6 pointer-coarse:pe-6",
                        )}
                      >
                        <Icon className="size-3.5 shrink-0" />
                        <span className="min-w-0 truncate">{label}</span>
                      </button>
                      {closable ? (
                        <button
                          type="button"
                          aria-label={t("tabs.close")}
                          title={t("tabs.close")}
                          onClick={(event) => {
                            event.stopPropagation();
                            closeDockTab(tab.key);
                          }}
                          className="pointer-events-none absolute inset-y-0 end-0.5 my-auto inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 group-focus-within/tab:pointer-events-auto group-focus-within/tab:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-70 hover:bg-foreground/10 hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100"
                        >
                          <XIcon className="size-3" />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
                <Menu>
                  <Tip label={t("drawer.tab.new")}>
                    <MenuTrigger
                      render={
                        <button
                          type="button"
                          aria-label={t("drawer.tab.new")}
                          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                        />
                      }
                    >
                      <PlusIcon className="size-3.5" />
                    </MenuTrigger>
                  </Tip>
                  <MenuPopup align="start" side="bottom" className="w-36">
                    <MenuItem onClick={() => addDockTab("side")}>
                      <SquarePenIcon className="size-3.5" />
                      {t("drawer.tab.agent")}
                    </MenuItem>
                    <MenuItem onClick={() => addDockTab("changes")}>
                      <GitBranchIcon className="size-3.5" />
                      {t("drawer.tab.changes")}
                    </MenuItem>
                    <MenuItem onClick={() => addDockTab("terminal")}>
                      <TerminalSquareIcon className="size-3.5" />
                      {t("drawer.tab.terminal")}
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <Tip label={maximized ? t("drawer.restore") : t("drawer.maximize")}>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    className="hidden md:inline-flex"
                    aria-label={maximized ? t("drawer.restore") : t("drawer.maximize")}
                    onClick={() => setMaximized((v) => !v)}
                  >
                    {maximized ? <Minimize2Icon className="size-3.5" /> : <Maximize2Icon className="size-3.5" />}
                  </Button>
                </Tip>
                <Tip label={t("common.close")}>
                  <Button size="icon-sm" variant="ghost" aria-label={t("common.close")} onClick={actions.closeDrawer}>
                    <XIcon />
                  </Button>
                </Tip>
              </div>
            </DrawerHeader>
            {drawer.kind === "changes" ? (
              <ChangesPanel threadId={threadId} embedded />
            ) : drawer.kind === "files" ? (
              <FilesPanel threadId={threadId} cwd={cwd} />
            ) : drawer.kind === "side" ? (
              <EmbeddedAgentPanel key={threadId} cwd={cwd} tabRoot={threadId} />
            ) : drawer.kind === "preview" ? (
              <PreviewPanel key={`${drawer.cwd}\n${drawer.path}`} cwd={drawer.cwd} path={drawer.path} line={drawer.line} embedded />
            ) : null}
            {terminalTabs.map((tab) => {
              const visible = drawer.kind === "terminal" && currentTab?.key === tab.key;
              if (!visible && !visitedTerminals[tab.key]) return null;
              return (
                <div key={tab.key} className={visible ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
                  <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Spinner className="size-4 text-muted-foreground" /></div>}>
                    <TerminalPanel cwd={cwd} />
                  </Suspense>
                </div>
              );
            })}
          </>
        ) : drawer.kind === "raw" ? (
          <RawLogPanel threadId={threadId} />
        ) : drawer.kind === "children" ? (
          <ChildSessionsList key={drawer.parentId} parentId={drawer.parentId} />
        ) : (
          <ChildSessionPeek key={drawer.threadId} threadId={drawer.threadId} fromParentId={drawer.fromParentId} />
        )}
        {isWinCustom ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("drawer.resize")}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onDoubleClick={() => {
              setMaximized(false);
              setDrawerWidth(480);
            }}
            className={cn(
              "absolute inset-y-0 -left-0.5 z-10 hidden w-1 cursor-col-resize transition-colors hover:bg-ring/40 md:block",
              dragWidth !== null && "bg-ring/50",
            )}
          />
        ) : null}
      </aside>
    </>
  );
}

function ChildSessionsList({ parentId }: { parentId: string }) {
  const t = useT();
  const now = useNow(30_000);
  const threads = useStore((s) => s.threads);
  const parent = useStore((s) => s.threads[parentId] ?? s.open[parentId]?.summary);
  const items = useStore((s) => s.open[parentId]?.items);
  const [loading, setLoading] = useState(true);
  const children = useMemo(
    () => Object.values(threads).filter((thread) => thread.parent?.threadId === parentId).sort((a, b) => (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt)),
    [threads, parentId],
  );
  const calls = useMemo(() => new Map(children.map((child) => [child.id, callOfChild(items ?? [], child.id)])), [children, items]);

  useEffect(() => {
    setLoading(true);
    actions
      .fetchChildren(parentId)
      .catch(() => undefined)
      .finally(() => setLoading(false));
  }, [parentId]);

  return (
    <>
      <DrawerHeader>
        <CornerDownRightIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {t("drawer.children", { n: Math.max(children.length, parent?.childCount ?? 0) })}
        </span>
        {loading ? <Spinner className="size-3.5 shrink-0 text-muted-foreground" /> : null}
        <Tip label={t("common.close")}>
          <Button size="icon-sm" variant="ghost" aria-label={t("common.close")} onClick={actions.closeDrawer}>
            <XIcon />
          </Button>
        </Tip>
      </DrawerHeader>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {children.length === 0 && !loading ? <p className="px-2 py-6 text-center text-sm text-muted-foreground">{t("drawer.noChildren")}</p> : null}
        {children.map((child) => (
          <button
            key={child.id}
            type="button"
            onClick={() => actions.openChildDrawer(child.id, parentId)}
            className="flex h-10 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-2 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <AgentIcon agentId={child.agentId} className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-sm">{child.title}</span>
            {child.parent?.callId === null ? (
              <span className="shrink-0 text-2xs text-muted-foreground/80">{t(`drawer.link.${child.parent.confidence}`)}</span>
            ) : null}
            <ChildOutcome
              child={child}
              call={calls.get(child.id)}
              callRunning={calls.get(child.id)?.status === "in_progress" && !!parent && (parent.live || parent.status !== "idle")}
            />
            <span className="w-8 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{relativeTime(child.updatedAt, t, now)}</span>
          </button>
        ))}
      </div>
    </>
  );
}

function ChildSessionPeek({ threadId, fromParentId }: { threadId: string; fromParentId?: string }) {
  const t = useT();
  const summary = useStore((s) => s.threads[threadId] ?? s.open[threadId]?.summary);
  const agentId = summary?.agentId ?? threadId.split(":")[0]!;
  const loaded = useStore((s) => !!s.open[threadId]);
  const connection = useStore((s) => s.connection);
  const [failure, setFailure] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setFailure(null);
    actions.retain(threadId);
    actions.openThread(threadId).catch((error: unknown) => {
      if (active) setFailure(error ?? true);
    });
    return () => {
      active = false;
      actions.release(threadId);
    };
  }, [threadId, attempt]);

  const reconnecting = failure instanceof RpcFailure && failure.code === "disconnected" && attempt < MAX_AUTO_RETRIES;
  useEffect(() => {
    if (reconnecting && connection === "open") setAttempt((n) => n + 1);
  }, [reconnecting, connection]);

  return (
    <>
      <DrawerHeader className="ps-2">
        {fromParentId ? (
          <Tip label={t("drawer.backToList")}>
            <Button size="icon-sm" variant="ghost" aria-label={t("drawer.backToList")} onClick={() => actions.openChildrenDrawer(fromParentId)}>
              <ArrowLeftIcon />
            </Button>
          </Tip>
        ) : (
          <span className="w-2" />
        )}
        <AgentIcon agentId={agentId} className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={summary?.title}>
          {summary?.title ?? t("drawer.child")}
        </span>
        {summary?.status === "running" ? <Spinner className="size-3.5 shrink-0 text-info-foreground" /> : null}
        <Button
          size="xs"
          variant="ghost-muted"
          aria-label={t("drawer.openFull")}
          onClick={() => {
            actions.closeDrawer();
            actions.navigate({ view: "thread", threadId });
          }}
        >
          <ExternalLinkIcon />
          <span className="@max-[17rem]:hidden">{t("drawer.openFull")}</span>
        </Button>
        <Tip label={t("common.close")}>
          <Button size="icon-sm" variant="ghost" aria-label={t("common.close")} onClick={actions.closeDrawer}>
            <XIcon />
          </Button>
        </Tip>
      </DrawerHeader>
      {failure && !loaded && !reconnecting ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center text-sm text-muted-foreground">
          <span>{t("thread.notFound")}</span>
          {failure instanceof RpcFailure ? <span className="max-w-full text-xs break-words">{failure.message}</span> : null}
          <Button size="sm" variant="outline" onClick={() => setAttempt((n) => n + 1)}>
            {t("common.retry")}
          </Button>
        </div>
      ) : (
        <Timeline threadId={threadId} />
      )}
    </>
  );
}
