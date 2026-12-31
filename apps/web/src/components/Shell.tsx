import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { CircleAlertIcon, CircleCheckIcon, InfoIcon, PanelLeftIcon, PanelLeftOpenIcon, WifiOffIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "~/i18n";
import { getDesktopChrome, useDesktopChrome } from "~/lib/desktopChrome";
import { samePath } from "~/lib/format";
import { binding, type CommandId, formatShortcut, isBareShortcut, matchesShortcut, useBinding } from "~/lib/keyboard";
import { cn, isMac, overlayOpen } from "~/lib/utils";
import { clampSidebarWidth, SIDEBAR_DEFAULT, SIDEBAR_MIN, setSidebarCollapsed, setSidebarWidth, setUiZoom, usePrefs } from "~/state/prefs";
import { actions, splitLayoutOf, useStore } from "~/state/store";
import { dismiss, toast, useToasts } from "~/state/toast";
import { CommandPalette } from "./CommandPalette";
import { EmptyState } from "./EmptyState";
import { useMediaQuery } from "./hooks";
import { ImageLightbox } from "./ImageLightbox";
import { SettingsSidebar, SettingsView } from "./settings/SettingsView";
import { useSplitPane } from "./splitPaneContext";
import { SplitView } from "./SplitView";
import { NewThread } from "./chat/NewThread";
import { quoteActiveSelection } from "./chat/SelectionActions";
import { stepTurn } from "./chat/TurnRail";
import { isQuickChatFolder, isScratchOrTempPath } from "~/lib/quickChats";
import { SidebarContent } from "./sidebar/Sidebar";
import { Button } from "./ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle, Tip } from "./ui/overlay";
import { WindowControls } from "./WindowChrome";

/** Whether page headers need to show on desktop to hold the expand-sidebar button. */
export function useSidebarCollapsed() {
  return usePrefs((s) => s.sidebarCollapsed);
}

/** Opens the drawer sidebar on small screens and, when the desktop sidebar is collapsed, expands it. */
export function MobileSidebarButton({ className }: { className?: string }) {
  const t = useT();
  const collapsed = useSidebarCollapsed();
  const shortcut = formatShortcut(useBinding("sidebar"));
  const pane = useSplitPane();
  if (pane && !pane.topLeft) return null;
  return (
    <>
      <Button
        size="icon-sm"
        variant="ghost"
        className={cn("-ms-1.5 md:hidden", className)}
        aria-label={t("sidebar.toggle")}
        onClick={() => useStore.setState({ mobileSidebarOpen: true })}
      >
        <PanelLeftIcon />
      </Button>
      {collapsed ? (
        <Tip label={shortcut ? `${t("sidebar.expand")} · ${shortcut}` : t("sidebar.expand")} side="bottom">
          <Button size="icon-sm" variant="ghost" className={cn("-ms-1.5 max-md:hidden", className)} aria-label={t("sidebar.expand")} onClick={actions.toggleSidebar}>
            <PanelLeftOpenIcon />
          </Button>
        </Tip>
      ) : null}
    </>
  );
}

function MobileSidebar() {
  const open = useStore((s) => s.mobileSidebarOpen);
  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => useStore.setState({ mobileSidebarOpen: next })}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-black/40 transition-opacity duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0 md:hidden" />
        <DialogPrimitive.Popup className="fixed inset-y-0 left-0 z-50 w-[min(20rem,calc(100vw-3rem))] border-r bg-sidebar pt-[env(safe-area-inset-top)] text-sidebar-foreground shadow-xl outline-none transition-transform duration-250 ease-(--ease-drawer) data-ending-style:-translate-x-full data-starting-style:-translate-x-full md:hidden">
          <SidebarContent />
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function ConnectionBanner() {
  const t = useT();
  const connection = useStore((s) => s.connection);
  const loaded = useStore((s) => s.threadsLoaded);
  if (connection === "open") return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+0.75rem)] z-[60] flex justify-center">
      <div className="dropdown-glass pointer-events-auto flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium shadow-lg">
        <WifiOffIcon className="size-3.5 text-warning-foreground" />
        {loaded ? t("conn.lost") : t("conn.connecting")}
        <button
          type="button"
          className="cursor-pointer rounded px-1.5 py-0.5 text-xs font-medium text-primary hover:bg-accent hover:text-accent-foreground"
          onClick={() => window.dispatchEvent(new Event("online"))}
        >
          {t("common.retry")}
        </button>
      </div>
    </div>
  );
}

function DetachConfirm() {
  const t = useT();
  const prompt = useStore((s) => s.detachPrompt);
  if (!prompt) return null;
  const reload = prompt.kind === "reload";
  const release = () => {
    actions.dismissDetachPrompt(true);
    if (!reload) void actions.detach(prompt.threadId, true).then((done) => done && toast.info(t("thread.detached")));
  };
  return (
    <Dialog open onOpenChange={(open) => !open && actions.dismissDetachPrompt()}>
      <DialogPopup className="max-w-md">
        <div className="flex flex-col gap-4 p-5">
          <div className="flex flex-col gap-1.5 pe-8">
            <DialogTitle>{t("thread.detachBackgroundTitle")}</DialogTitle>
            <DialogDescription>
              {reload
                ? t("thread.reloadBackgroundBody")
                : `${prompt.message} ${t("thread.detachBackgroundBody")}`}
            </DialogDescription>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => actions.dismissDetachPrompt()}>
              {t("common.cancel")}
            </Button>
            <Button variant="destructive" onClick={release}>
              {t(reload ? "thread.reloadBackgroundConfirm" : "thread.detachBackgroundConfirm")}
            </Button>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

function Toasts() {
  const toasts = useToasts((s) => s.toasts);
  return (
    // Top right below the header, as in T3 Code, so a notice never covers send or stop.
    <div className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+var(--workspace-topbar-height)+0.5rem)] z-[150] flex flex-col items-center gap-2 px-4 sm:right-4 sm:left-auto sm:items-end sm:px-0">
      {toasts.map((toast) => {
        const Icon = toast.kind === "error" ? CircleAlertIcon : toast.kind === "success" ? CircleCheckIcon : InfoIcon;
        return (
          <div key={toast.id} className="dropdown-glass pointer-events-auto flex max-w-sm items-center gap-2 rounded-xl px-3 py-2.5 text-sm shadow-lg">
            <Icon className={cn("size-4 shrink-0", toast.kind === "error" ? "text-error" : toast.kind === "success" ? "text-success" : "text-info")} />
            <span className="min-w-0 flex-1">{toast.text}</span>
            {toast.action ? (
              <button
                type="button"
                onClick={() => {
                  toast.action?.onClick();
                  dismiss(toast.id);
                }}
                className="shrink-0 rounded-md px-2 py-0.5 text-xs font-medium text-primary hover:bg-accent"
              >
                {toast.action.label}
              </button>
            ) : null}
            <button type="button" onClick={() => dismiss(toast.id)} className="shrink-0 text-muted-foreground hover:text-foreground">
              <XIcon className="size-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function Shell() {
  const t = useT();
  const route = useStore((s) => s.route);
  const collapsed = useSidebarCollapsed();
  const savedWidth = usePrefs((s) => s.sidebarWidth);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [previewCollapse, setPreviewCollapse] = useState(false);
  const dragRef = useRef<{ x: number; width: number } | null>(null);
  const shellRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const viewport = window.visualViewport;
    const shell = shellRef.current;
    if (!viewport || !shell) return;

    const fitViewport = () => {
      if (viewport.scale === 1 && viewport.height > 0 && viewport.height < window.innerHeight - 1) {
        shell.style.setProperty("--lunee-viewport-height", `${viewport.height}px`);
        shell.style.setProperty("--lunee-viewport-top", `${viewport.offsetTop}px`);
      } else {
        shell.style.removeProperty("--lunee-viewport-height");
        shell.style.removeProperty("--lunee-viewport-top");
      }
    };
    fitViewport();
    viewport.addEventListener("resize", fitViewport);
    viewport.addEventListener("scroll", fitViewport);
    return () => {
      viewport.removeEventListener("resize", fitViewport);
      viewport.removeEventListener("scroll", fitViewport);
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      const state = useStore.getState();
      const threadId = state.route.view === "thread" ? state.route.threadId : null;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const typing = !!target?.closest("input, textarea, select, [contenteditable='true']");
      const inComposer = !!target?.matches("textarea[data-composer]");
      const run = (id: CommandId, action: () => void, available = true) => {
        const shortcut = binding(id);
        if (!available || !matchesShortcut(event, shortcut)) return false;
        if (isBareShortcut(shortcut) && (id === "stop" ? !inComposer : typing)) return false;
        event.preventDefault();
        action();
        return true;
      };
      const summary = threadId ? (state.open[threadId]?.summary ?? state.threads[threadId]) : undefined;
      const running = summary?.status === "running" || summary?.status === "awaiting_input";
      const hasTabs = !!threadId || state.route.view === "terminal" || state.route.view === "editor";
      const quiet = !overlayOpen() && !state.paletteOpen;
      if (
        run(
          "palette",
          () =>
            useStore.setState((current) => ({
              paletteOpen: !current.paletteOpen,
              paletteArchived: current.paletteOpen ? current.paletteArchived : false,
            })),
          !overlayOpen() || state.paletteOpen,
        ) ||
        run("find", () => {
          const selected = window.getSelection()?.toString().trim();
          actions.openFind(threadId!, selected && selected.length <= 200 && !/[\r\n]/.test(selected) ? selected : undefined);
        }, !!threadId && quiet) ||
        run("quoteSelection", () => {
          quoteActiveSelection(threadId!);
        }, !!threadId && quiet) ||
        run("splitRight", () => actions.splitFocused("right"), hasTabs && quiet) ||
        run("splitDown", () => actions.splitFocused("down"), hasTabs && quiet) ||
        run("sidebar", () => actions.toggleSidebar(), quiet) ||
        run("newThread", () => {
          const rawCwd = summary?.cwd?.trim() ? summary.cwd : null;
          const known = rawCwd ? state.projects.find((project) => samePath(project.path, rawCwd)) : undefined;
          const cwd =
            rawCwd && (!known || known.exists) && !isQuickChatFolder(rawCwd, state.projects, state.app) && !isScratchOrTempPath(rawCwd)
              ? (known?.path ?? rawCwd)
              : null;
          actions.navigate({ view: "new", projectPath: cwd, agentId: null });
        }, quiet) ||
        run("changes", () => actions.toggleChangesDrawer(), !!threadId && quiet) ||
        run("rawLog", () => actions.toggleRawDrawer(), !!threadId && quiet) ||
        run("previousTurn", () => stepTurn(-1), !!threadId && quiet) ||
        run("nextTurn", () => stepTurn(1), !!threadId && quiet) ||
        run("previousThread", () => actions.cycleThread(-1), quiet && !(event.target instanceof HTMLSelectElement)) ||
        run("nextThread", () => actions.cycleThread(1), quiet && !(event.target instanceof HTMLSelectElement)) ||
        run("navBack", () => void actions.goBack(), quiet && !(event.target instanceof HTMLSelectElement)) ||
        run("navForward", () => void actions.goForward(), quiet && !(event.target instanceof HTMLSelectElement)) ||
        run("focusComposer", () => (document.querySelector<HTMLTextAreaElement>("[data-focused] textarea[data-composer]") ?? document.querySelector<HTMLTextAreaElement>("textarea[data-composer]"))?.focus(), quiet) ||
        run("stop", () => void actions.interrupt(threadId!), !!threadId && running && quiet)
      ) {
        return;
      }
      const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (mod && !event.altKey && getDesktopChrome().chrome !== "web") {
        if (event.key === "=" || event.key === "+") {
          event.preventDefault();
          setUiZoom(usePrefs.getState().uiZoom + 0.1);
          return;
        }
        if (event.key === "-" || event.key === "_") {
          event.preventDefault();
          setUiZoom(usePrefs.getState().uiZoom - 0.1);
          return;
        }
        if (!event.shiftKey && event.key === "0") {
          event.preventDefault();
          setUiZoom(1);
          return;
        }
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && quiet && !(event.target instanceof HTMLSelectElement)) {
        const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
        if (digit) {
          event.preventDefault();
          actions.jumpToActive(Number(digit) - 1);
          return;
        }
      }
      if (event.key === "Escape" && state.rightDrawer && !state.paletteOpen && !state.mobileSidebarOpen && !state.lightbox && !overlayOpen()) {
        actions.closeDrawer();
      }
    };
    const onMouseNav = (event: MouseEvent) => {
      if (event.button !== 3 && event.button !== 4) return;
      if (overlayOpen() || useStore.getState().paletteOpen || useStore.getState().lightbox) return;
      event.preventDefault();
      if (event.button === 3) actions.goBack();
      else actions.goForward();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mouseup", onMouseNav);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mouseup", onMouseNav);
    };
  }, []);

  const effectiveCollapsed = collapsed || previewCollapse;
  const { chrome } = useDesktopChrome();
  const isWinCustom = chrome === "custom";
  const wide = useMediaQuery("(min-width: 48rem)");
  const hasSplitDrawer = useStore((s) => {
    const panes = wide ? splitLayoutOf(s, usePrefs.getState().tabGroups)?.layout.root.type === "split" : false;
    return panes || Boolean(s.rightDrawer && (s.route.view === "thread" || s.route.view === "editor" || s.route.view === "terminal"));
  });
  const sidebarWidth = dragWidth ?? savedWidth;
  const onSidebarPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || collapsed) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { x: event.clientX, width: sidebarWidth };
    setDragWidth(sidebarWidth);
    setPreviewCollapse(false);
  };
  const onSidebarPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = dragRef.current;
    if (!start) return;
    const raw = start.width + (event.clientX - start.x);
    if (raw < SIDEBAR_MIN - 48) {
      setPreviewCollapse(true);
    } else {
      setPreviewCollapse(false);
      setDragWidth(clampSidebarWidth(raw));
    }
  };
  const onSidebarPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
    if (previewCollapse) {
      setPreviewCollapse(false);
      setDragWidth(null);
      setSidebarCollapsed(true);
      return;
    }
    if (dragWidth !== null) setSidebarWidth(dragWidth);
    setDragWidth(null);
  };

  return (
    <div
      ref={shellRef}
      className={cn(
        "relative top-[var(--lunee-viewport-top,0px)] flex h-[calc(var(--lunee-viewport-height,100dvh)-env(safe-area-inset-top))] min-h-0 w-full",
        !isWinCustom && "md:gap-2 md:p-2",
        dragWidth !== null && "select-none",
      )}
    >
      <aside
        data-app-sidebar
        data-collapsed={effectiveCollapsed || undefined}
        inert={effectiveCollapsed}
        style={effectiveCollapsed ? undefined : { width: sidebarWidth }}
        className={cn(
          "sidebar-glass relative hidden h-full shrink-0 overflow-hidden text-sidebar-foreground md:block",
          !isWinCustom && "md:rounded-[20px]",
          dragWidth === null && "transition-[width,border-color,opacity] duration-200 ease-out",
          effectiveCollapsed
            ? cn("w-0 border-0 opacity-0", !isWinCustom && "md:-me-2")
            : isWinCustom
              ? "border-r border-white/40 dark:border-white/[0.08]"
              : "border-sidebar-border/80 md:border md:border-white/55 dark:md:border-white/[0.11]",
        )}
      >
        <div className="h-full" style={{ width: sidebarWidth }}>
          {route.view === "settings" ? <SettingsSidebar section={route.section} /> : <SidebarContent />}
        </div>
        {!collapsed && isWinCustom ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("drawer.resize")}
            onPointerDown={onSidebarPointerDown}
            onPointerMove={onSidebarPointerMove}
            onPointerUp={onSidebarPointerUp}
            onPointerCancel={onSidebarPointerUp}
            onDoubleClick={() => setSidebarWidth(SIDEBAR_DEFAULT)}
            className={cn(
              "absolute inset-y-0 -right-0.5 z-20 hidden w-1.5 cursor-col-resize transition-colors hover:bg-ring/40 md:block",
              dragWidth !== null && "bg-ring/50",
            )}
          />
        ) : null}
      </aside>
      {!effectiveCollapsed && !isWinCustom ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("drawer.resize")}
          onPointerDown={onSidebarPointerDown}
          onPointerMove={onSidebarPointerMove}
          onPointerUp={onSidebarPointerUp}
          onPointerCancel={onSidebarPointerUp}
          onDoubleClick={() => setSidebarWidth(SIDEBAR_DEFAULT)}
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
      <MobileSidebar />
      <main
        className={cn(
          "relative flex min-h-0 min-w-0 flex-1 flex-col",
          hasSplitDrawer && !isWinCustom
            ? "overflow-visible bg-transparent md:bg-transparent md:shadow-none md:backdrop-blur-none"
            : cn(
                "pane-glass overflow-hidden",
                !isWinCustom && "md:rounded-[20px] md:border md:border-white/55 dark:md:border-white/[0.11]",
              ),
        )}
      >
        {route.view === "thread" || route.view === "terminal" || route.view === "editor" || (route.view === "new" && route.tabRoot) ? (
          <SplitView />
        ) : route.view === "new" ? (
          <NewThread projectPath={route.projectPath} agentId={route.agentId} />
        ) : route.view === "settings" ? (
          <SettingsView section={route.section} />
        ) : (
          <EmptyState />
        )}
      </main>
      <CommandPalette />
      <ImageLightbox />
      <WindowControls />
      <ConnectionBanner />
      <Toasts />
      <DetachConfirm />
    </div>
  );
}
