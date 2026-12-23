import {
  ArrowLeftIcon,
  CornerDownRightIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  FolderTreeIcon,
  GitPullRequestIcon,
  Maximize2Icon,
  Minimize2Icon,
  TerminalSquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "~/i18n";
import { basename, relativeTime } from "~/lib/format";
import { cn } from "~/lib/utils";
import { DRAWER_MIN, clampDrawerWidth, setDrawerWidth, usePrefs } from "~/state/prefs";
import { actions, useStore } from "~/state/store";
import { AgentIcon } from "./AgentIcon";
import { ChildOutcome, callOfChild } from "./chat/ChildOutcome";
import { Timeline } from "./chat/Timeline";
import { ChangesPanel } from "./drawer/ChangesPanel";
import { DrawerHeader } from "./drawer/DrawerHeader";
import { FilesPanel } from "./drawer/FilesPanel";
import { PreviewPanel } from "./drawer/PreviewPanel";
import { PrPanel } from "./drawer/PrPanel";
import { SidePanel } from "./drawer/SidePanel";
import { TerminalPanel } from "./drawer/TerminalPanel";
import { useMediaQuery, useNow } from "./hooks";
import { RawLogPanel } from "./RawLogPanel";
import { Button } from "./ui/button";
import { Tip } from "./ui/overlay";
import { Spinner } from "./ui/primitives";

const MAX_VIEWPORT_SHARE = 0.72;

function maxWidth() {
  return Math.max(DRAWER_MIN, Math.floor(window.innerWidth * MAX_VIEWPORT_SHARE));
}

type DockTab = "changes" | "files" | "pr" | "terminal";

const DOCK_TABS: { id: DockTab; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: "changes", label: "更改", icon: FileDiffIcon },
  { id: "files", label: "文件", icon: FolderTreeIcon },
  { id: "pr", label: "PR", icon: GitPullRequestIcon },
  { id: "terminal", label: "终端", icon: TerminalSquareIcon },
];

/** The right-side multi-tab workspace dock. */
export function RightDrawer({ threadId }: { threadId: string }) {
  const drawer = useStore((s) => s.rightDrawer);
  const summary = useStore((s) => s.threads[threadId] ?? s.open[threadId]?.summary);
  const cwd = summary?.cwd ?? null;
  const saved = usePrefs((s) => s.drawerWidth);
  const desktop = useMediaQuery("(min-width: 48rem)");
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [maximized, setMaximized] = useState(false);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const t = useT();
  if (!drawer) return null;

  const isDockKind =
    drawer.kind === "changes" ||
    drawer.kind === "files" ||
    drawer.kind === "pr" ||
    drawer.kind === "terminal" ||
    drawer.kind === "preview";

  const width = maximized ? Math.floor(window.innerWidth * 0.85) : Math.min(dragWidth ?? saved, maxWidth());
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

  const openDockTab = (id: DockTab) => {
    if (id === "changes") actions.openChangesDrawer();
    else if (id === "files") actions.openFilesDrawer();
    else if (id === "pr") actions.openPrDrawer();
    else actions.openTerminalDrawer();
  };

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/40 md:hidden" aria-hidden data-no-drag onClick={actions.closeDrawer} />
      <aside
        data-right-drawer={drawer.kind}
        style={desktop ? { width } : undefined}
        className={cn(
          "fixed inset-y-0 right-0 z-40 flex min-h-0 w-[min(100vw,32rem)] animate-drawer-in flex-col border-l bg-background pt-[env(safe-area-inset-top)] shadow-xl md:relative md:inset-auto md:z-auto md:shrink-0 md:pt-0 md:shadow-none",
          dragWidth === null && "md:transition-[width] md:duration-200 md:ease-(--ease-drawer)",
          dragWidth !== null && "select-none",
        )}
      >
        {isDockKind ? (
          <>
            <DrawerHeader className="gap-1 px-2">
              <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto no-scrollbar">
                {DOCK_TABS.map(({ id, label, icon: Icon }) => {
                  const active = drawer.kind === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => openDockTab(id)}
                      className={cn(
                        "inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors",
                        active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                      )}
                    >
                      <Icon className="size-3.5 shrink-0" />
                      <span className="@max-[22rem]:hidden">{label}</span>
                    </button>
                  );
                })}
                {drawer.kind === "preview" ? (
                  <span className="inline-flex h-7 max-w-36 shrink-0 items-center gap-1 rounded-md bg-accent px-2 text-xs font-medium text-foreground">
                    <span className="truncate">{basename(drawer.path) || drawer.path}</span>
                  </span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <Tip label={maximized ? "还原" : "最大化"}>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    className="hidden md:inline-flex"
                    aria-label={maximized ? "还原" : "最大化"}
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
            ) : drawer.kind === "pr" ? (
              <PrPanel threadId={threadId} cwd={cwd} />
            ) : drawer.kind === "terminal" ? (
              <TerminalPanel cwd={cwd} />
            ) : (
              <PreviewPanel key={`${drawer.cwd}\n${drawer.path}`} cwd={drawer.cwd} path={drawer.path} line={drawer.line} embedded />
            )}
          </>
        ) : drawer.kind === "raw" ? (
          <RawLogPanel threadId={threadId} />
        ) : drawer.kind === "children" ? (
          <ChildSessionsList key={drawer.parentId} parentId={drawer.parentId} />
        ) : drawer.kind === "side" ? (
          <SidePanel key={threadId} threadId={threadId} />
        ) : (
          <ChildSessionPeek key={drawer.threadId} threadId={drawer.threadId} fromParentId={drawer.fromParentId} />
        )}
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

  useEffect(() => {
    actions.retain(threadId);
    return () => actions.release(threadId);
  }, [threadId]);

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
      <Timeline threadId={threadId} />
    </>
  );
}
