import { Code2Icon, Columns2Icon, LoaderCircleIcon, PlusIcon, Rows2Icon, SquarePenIcon, SquareTerminalIcon, XIcon } from "lucide-react";
import { useEffect } from "react";
import { useT } from "~/i18n";
import { formatShortcut, useBinding } from "~/lib/keyboard";
import { cn } from "~/lib/utils";
import { closeTabInGroups, rememberGroupActiveTab, usePrefs } from "~/state/prefs";
import { actions, useStore } from "~/state/store";
import { clearPendingArchive, findGroupRoot, getGroupActiveTab, getGroupTabs, markPendingArchive } from "~/state/tabGroups";
import { AgentIcon } from "./AgentIcon";
import { useSplitPane } from "./splitPaneContext";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger, Tip } from "./ui/overlay";

/**
 * Paseo-style top tab bar scoped strictly to the active sidebar item.
 * - Each sidebar item (project thread or quick chat) owns its own isolated tab group.
 * - Clicking "+" opens a new draft tab inside this sidebar item without adding a row to the left sidebar.
 * - Switching to another sidebar item immediately switches the tab bar to that item's own tabs.
 */
export function ThreadTabs({
  activeId,
  tabRoot = null,
  activeTerminalId = null,
  activeEditorId = null,
  projectPath,
  quickChat = false,
}: {
  activeId: string | null;
  tabRoot?: string | null;
  activeTerminalId?: string | null;
  activeEditorId?: string | null;
  projectPath: string | null;
  quickChat?: boolean;
}) {
  const t = useT();
  const pane = useSplitPane();
  const splitRight = formatShortcut(useBinding("splitRight"));
  const splitDown = formatShortcut(useBinding("splitDown"));
  const tabGroups = usePrefs((s) => s.tabGroups);
  const threads = useStore((s) => s.threads);
  const unreadCompleted = useStore((s) => s.unreadCompleted);
  const terminalTabsMap = useStore((s) => s.terminalTabs);
  const editorTabsMap = useStore((s) => s.editorTabs);

  const rootId = activeId ? findGroupRoot(tabGroups, activeId) : tabRoot ? findGroupRoot(tabGroups, tabRoot) : null;

  const focused = pane?.focused ?? true;
  useEffect(() => {
    if (activeId && focused) rememberGroupActiveTab(activeId);
  }, [activeId, focused]);

  if (!rootId) return null;

  const isDraftActive = activeId === null && tabRoot !== null && !activeTerminalId && !activeEditorId;
  const rawTabs = getGroupTabs(tabGroups, rootId);
  const shown = rawTabs.filter((id) => threads[id] || id === activeId);
  const termTabs = terminalTabsMap[rootId] ?? [];
  const edTabs = editorTabsMap[rootId] ?? [];
  const inPane = (key: string) => !pane?.tabs || pane.tabs.has(key);
  const canCloseRealTab = shown.length > 1 || termTabs.length > 0 || edTabs.length > 0;
  const activeCwd = projectPath || threads[rootId]?.cwd || null;

  const closeRealTab = (id: string) => {
    if (!canCloseRealTab) {
      actions.navigate({
        view: "new",
        projectPath: quickChat ? null : projectPath,
        agentId: null,
      }, true);
      return;
    }
    const after = actions.splitRouteAfterClose(`thread:${id}`);
    const { navigateTo, archivedId } = closeTabInGroups(id);
    if (archivedId) {
      markPendingArchive(archivedId);
      void actions.updateThread(archivedId, { archived: true }).finally(() => clearPendingArchive(archivedId));
    }
    if (id === activeId && (after || navigateTo)) {
      actions.navigate(after ?? { view: "thread", threadId: navigateTo! }, true);
    }
  };

  const closeDraftTab = () => {
    if (actions.closeSplitDraft()) return;
    const target = getGroupActiveTab(tabGroups, rootId, threads);
    actions.navigate({ view: "thread", threadId: threads[target] ? target : (shown[shown.length - 1] ?? rootId) }, true);
  };

  const openNewTab = () => {
    if (isDraftActive) return;
    actions.navigate({
      view: "new",
      projectPath: quickChat ? null : projectPath,
      agentId: null,
      tabRoot: rootId,
    });
  };

  return (
    <div
      className="flex min-w-0 items-center gap-0.5"
      data-no-drag
      data-thread-tabs
      data-tab-root={rootId}
      role="tablist"
      aria-label={t("tabs.open")}
    >
      <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
        {shown.filter((id) => inPane(`thread:${id}`)).map((id) => {
          const thread = threads[id];
          const active = id === activeId;
          const title = thread?.title?.trim() || t("sidebar.newThread");
          const running = thread?.status === "running";
          return (
            <div
              key={id}
              role="tab"
              aria-selected={active}
              data-thread-tab={id}
              onPointerDown={(event) => pane?.startDrag(`thread:${id}`, event)}
              className={cn(
                "group/tab relative flex h-7 max-w-44 min-w-0 shrink-0 items-center overflow-hidden rounded-full px-2.5 text-sm transition-[background-color,color,box-shadow]",
                active
                  ? "bg-popover text-foreground shadow-[0_1px_3px_rgb(35_25_15/8%),0_0_0_0.5px_rgb(35_25_15/7%)] dark:bg-white/[0.12] dark:shadow-[inset_0_1px_0_rgb(255_255_255/10%),0_1px_3px_rgb(0_0_0/30%)]"
                  : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
              )}
            >
              <button
                type="button"
                onClick={() => {
                  if (!active) actions.navigate({ view: "thread", threadId: id });
                }}
                title={title}
                className="flex min-w-0 cursor-pointer items-center gap-1.5 outline-none group-hover/tab:[mask-image:linear-gradient(to_right,black_calc(100%-2.25rem),transparent_calc(100%-1rem))] group-focus-within/tab:[mask-image:linear-gradient(to_right,black_calc(100%-2.25rem),transparent_calc(100%-1rem))] rtl:group-hover/tab:[mask-image:linear-gradient(to_left,black_calc(100%-2.25rem),transparent_calc(100%-1rem))] rtl:group-focus-within/tab:[mask-image:linear-gradient(to_left,black_calc(100%-2.25rem),transparent_calc(100%-1rem))]"
              >
                {thread ? <AgentIcon agentId={thread.agentId} className="size-3.5 shrink-0" /> : null}
                <span className="min-w-0 truncate">{title}</span>
                {running ? (
                  <LoaderCircleIcon className="size-3 shrink-0 animate-spin text-info-foreground" />
                ) : unreadCompleted[id] ? (
                  <span role="img" className="size-1.5 shrink-0 rounded-full bg-info" aria-label={t("sidebar.unread")} />
                ) : null}
              </button>
              <button
                type="button"
                aria-label={t("tabs.close")}
                title={t("tabs.close")}
                onClick={(event) => {
                  event.stopPropagation();
                  closeRealTab(id);
                }}
                className="pointer-events-none absolute inset-y-0 end-1 my-auto inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 group-focus-within/tab:pointer-events-auto group-focus-within/tab:opacity-100 hover:bg-foreground/10 hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100"
              >
                <XIcon className="size-3" />
              </button>
            </div>
          );
        })}
        {[
          ...termTabs.map((tab, idx) => ({ kind: "terminal" as const, tab, order: tab.createdAt ?? 0, idx })),
          ...edTabs.map((tab, idx) => ({ kind: "editor" as const, tab, order: tab.createdAt ?? 0, idx: termTabs.length + idx })),
        ]
          .filter((item) => inPane(`${item.kind}:${item.tab.id}`))
          .sort((a, b) => a.order - b.order || a.idx - b.idx)
          .map((item) => {
            if (item.kind === "terminal") {
              const tab = item.tab;
              const active = tab.id === activeTerminalId;
              return (
                <div
                  key={tab.id}
                  onPointerDown={(event) => pane?.startDrag(`terminal:${tab.id}`, event)}
                  role="tab"
                  aria-selected={active}
                  className={cn(
                    "group/tab relative flex h-7 max-w-44 min-w-0 shrink-0 items-center overflow-hidden rounded-full px-2.5 text-sm transition-[background-color,color,box-shadow]",
                    active
                      ? "bg-popover text-foreground shadow-[0_1px_3px_rgb(35_25_15/8%),0_0_0_0.5px_rgb(35_25_15/7%)] dark:bg-white/[0.12] dark:shadow-[inset_0_1px_0_rgb(255_255_255/10%),0_1px_3px_rgb(0_0_0/30%)]"
                      : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (!active) actions.navigate({ view: "terminal", tabRoot: rootId, terminalId: tab.id, cwd: tab.cwd });
                    }}
                    title={tab.title}
                    className="flex min-w-0 cursor-pointer items-center gap-1.5 outline-none group-hover/tab:[mask-image:linear-gradient(to_right,black_calc(100%-2.25rem),transparent_calc(100%-1rem))] group-focus-within/tab:[mask-image:linear-gradient(to_right,black_calc(100%-2.25rem),transparent_calc(100%-1rem))] rtl:group-hover/tab:[mask-image:linear-gradient(to_left,black_calc(100%-2.25rem),transparent_calc(100%-1rem))] rtl:group-focus-within/tab:[mask-image:linear-gradient(to_left,black_calc(100%-2.25rem),transparent_calc(100%-1rem))]"
                  >
                    <SquareTerminalIcon className="size-3.5 shrink-0" />
                    <span className="min-w-0 truncate">{tab.title}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t("terminal.closeTab")}
                    title={t("terminal.closeTab")}
                    onClick={(event) => {
                      event.stopPropagation();
                      actions.closeTerminalTab(rootId, tab.id);
                    }}
                    className="pointer-events-none absolute inset-y-0 end-1 my-auto inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 group-focus-within/tab:pointer-events-auto group-focus-within/tab:opacity-100 hover:bg-foreground/10 hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100"
                  >
                    <XIcon className="size-3" />
                  </button>
                </div>
              );
            }
            const tab = item.tab;
            const active = tab.id === activeEditorId;
            return (
              <div
                key={tab.id}
                onPointerDown={(event) => pane?.startDrag(`editor:${tab.id}`, event)}
                role="tab"
                aria-selected={active}
                className={cn(
                  "group/tab relative flex h-7 max-w-44 min-w-0 shrink-0 items-center overflow-hidden rounded-full px-2.5 text-sm transition-[background-color,color,box-shadow]",
                  active
                    ? "bg-popover text-foreground shadow-[0_1px_3px_rgb(35_25_15/8%),0_0_0_0.5px_rgb(35_25_15/7%)] dark:bg-white/[0.12] dark:shadow-[inset_0_1px_0_rgb(255_255_255/10%),0_1px_3px_rgb(0_0_0/30%)]"
                    : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  onClick={() => {
                    if (!active) actions.navigate({ view: "editor", tabRoot: rootId, editorId: tab.id, cwd: tab.cwd });
                  }}
                  title={tab.title}
                  className="flex min-w-0 cursor-pointer items-center gap-1.5 outline-none group-hover/tab:[mask-image:linear-gradient(to_right,black_calc(100%-2.25rem),transparent_calc(100%-1rem))] group-focus-within/tab:[mask-image:linear-gradient(to_right,black_calc(100%-2.25rem),transparent_calc(100%-1rem))] rtl:group-hover/tab:[mask-image:linear-gradient(to_left,black_calc(100%-2.25rem),transparent_calc(100%-1rem))] rtl:group-focus-within/tab:[mask-image:linear-gradient(to_left,black_calc(100%-2.25rem),transparent_calc(100%-1rem))]"
                >
                  <Code2Icon className="size-3.5 shrink-0" />
                  <span className="min-w-0 truncate">{tab.title}</span>
                </button>
                <button
                  type="button"
                  aria-label={t("editor.closeTab")}
                  title={t("editor.closeTab")}
                  onClick={(event) => {
                    event.stopPropagation();
                    actions.closeEditorTab(rootId, tab.id);
                  }}
                  className="pointer-events-none absolute inset-y-0 end-1 my-auto inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 group-focus-within/tab:pointer-events-auto group-focus-within/tab:opacity-100 hover:bg-foreground/10 hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100"
                >
                  <XIcon className="size-3" />
                </button>
              </div>
            );
          })}
        {isDraftActive ? (
          <div
            role="tab"
            aria-selected
            data-draft-tab
            onPointerDown={(event) => pane?.startDrag("draft", event)}
            className="group/tab relative flex h-7 max-w-44 min-w-0 shrink-0 items-center overflow-hidden rounded-full bg-popover px-2.5 text-sm text-foreground shadow-[0_1px_3px_rgb(35_25_15/8%),0_0_0_0.5px_rgb(35_25_15/7%)] dark:bg-white/[0.12] dark:shadow-[inset_0_1px_0_rgb(255_255_255/10%),0_1px_3px_rgb(0_0_0/30%)]"
          >
            <span className="min-w-0 truncate group-hover/tab:[mask-image:linear-gradient(to_right,black_calc(100%-2.25rem),transparent_calc(100%-1rem))] group-focus-within/tab:[mask-image:linear-gradient(to_right,black_calc(100%-2.25rem),transparent_calc(100%-1rem))] rtl:group-hover/tab:[mask-image:linear-gradient(to_left,black_calc(100%-2.25rem),transparent_calc(100%-1rem))] rtl:group-focus-within/tab:[mask-image:linear-gradient(to_left,black_calc(100%-2.25rem),transparent_calc(100%-1rem))]">{t("sidebar.newThread")}</span>
            <button
              type="button"
              aria-label={t("tabs.close")}
              title={t("tabs.close")}
              onClick={closeDraftTab}
              className="pointer-events-none absolute inset-y-0 end-1 my-auto inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 group-focus-within/tab:pointer-events-auto group-focus-within/tab:opacity-100 hover:bg-foreground/10 hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100"
            >
              <XIcon className="size-3" />
            </button>
          </div>
        ) : null}
      </div>
      <Menu>
        <Tip label={t("tabs.newThread")}>
          <MenuTrigger
            render={
              <button
                type="button"
                aria-label={t("tabs.newThread")}
                data-new-thread-tab
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              />
            }
          >
            <PlusIcon className="size-4" />
          </MenuTrigger>
        </Tip>
        <MenuPopup align="start" className="w-52">
          <MenuItem onClick={openNewTab}>
            <SquarePenIcon />
            {t("tab.agent")}
          </MenuItem>
          <MenuItem
            onClick={() => {
              if (activeCwd) actions.openNewEditorTab(rootId, activeCwd);
              else actions.openFilesDrawer();
            }}
          >
            <Code2Icon />
            {t("tab.editor")}
          </MenuItem>
          <MenuItem
            onClick={() => {
              if (activeCwd) actions.openNewTerminalTab(rootId, activeCwd);
              else actions.openTerminalDrawer();
            }}
          >
            <SquareTerminalIcon />
            {t("tab.terminal")}
          </MenuItem>
          {pane ? (
            <>
              <MenuSeparator className="max-md:hidden" />
              <MenuItem className="max-md:hidden" onClick={() => actions.splitFocused("right")}>
                <Columns2Icon />
                {t("split.right")}
                {splitRight ? <kbd className="ms-auto font-sans text-xs text-muted-foreground">{splitRight}</kbd> : null}
              </MenuItem>
              <MenuItem className="max-md:hidden" onClick={() => actions.splitFocused("down")}>
                <Rows2Icon />
                {t("split.down")}
                {splitDown ? <kbd className="ms-auto font-sans text-xs text-muted-foreground">{splitDown}</kbd> : null}
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
    </div>
  );
}
