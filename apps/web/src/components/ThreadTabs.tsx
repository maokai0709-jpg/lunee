import { LoaderCircleIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect } from "react";
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { closeTabInGroups, rememberGroupActiveTab, usePrefs } from "~/state/prefs";
import { actions, useStore } from "~/state/store";
import { clearPendingArchive, findGroupRoot, getGroupActiveTab, getGroupTabs, markPendingArchive } from "~/state/tabGroups";
import { AgentIcon } from "./AgentIcon";
import { Tip } from "./ui/overlay";

/**
 * Paseo-style top tab bar scoped strictly to the active sidebar item.
 * - Each sidebar item (project thread or quick chat) owns its own isolated tab group.
 * - Clicking "+" opens a new draft tab inside this sidebar item without adding a row to the left sidebar.
 * - Switching to another sidebar item immediately switches the tab bar to that item's own tabs.
 */
export function ThreadTabs({
  activeId,
  tabRoot = null,
  projectPath,
  quickChat = false,
}: {
  activeId: string | null;
  tabRoot?: string | null;
  projectPath: string | null;
  quickChat?: boolean;
}) {
  const t = useT();
  const tabGroups = usePrefs((s) => s.tabGroups);
  const threads = useStore((s) => s.threads);

  const rootId = activeId ? findGroupRoot(tabGroups, activeId) : tabRoot ? findGroupRoot(tabGroups, tabRoot) : null;

  useEffect(() => {
    if (activeId) rememberGroupActiveTab(activeId);
  }, [activeId]);

  if (!rootId) return null;

  const isDraftActive = activeId === null && tabRoot !== null;
  const rawTabs = getGroupTabs(tabGroups, rootId);
  const shown = rawTabs.filter((id) => threads[id] || id === activeId || id === rootId);
  const canCloseRealTab = shown.length > 1;

  const closeRealTab = (id: string) => {
    if (!canCloseRealTab) {
      actions.navigate({
        view: "new",
        projectPath: quickChat ? null : projectPath,
        agentId: null,
      }, true);
      return;
    }
    const { navigateTo, archivedId } = closeTabInGroups(id);
    if (archivedId) {
      markPendingArchive(archivedId);
      void actions.updateThread(archivedId, { archived: true }).finally(() => clearPendingArchive(archivedId));
    }
    if (id === activeId && navigateTo) {
      actions.navigate({ view: "thread", threadId: navigateTo }, true);
    }
  };

  const closeDraftTab = () => {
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
        {shown.map((id) => {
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
              className={cn(
                "group/tab relative flex h-7 max-w-44 min-w-0 shrink-0 items-center overflow-hidden rounded-(--control-radius) px-2 text-sm",
                active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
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
                {running ? <LoaderCircleIcon className="size-3 shrink-0 animate-spin text-info-foreground" /> : null}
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
        {isDraftActive ? (
          <div
            role="tab"
            aria-selected
            data-draft-tab
            className="group/tab relative flex h-7 max-w-44 min-w-0 shrink-0 items-center overflow-hidden rounded-(--control-radius) bg-accent px-2 text-sm text-foreground"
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
      <Tip label={t("tabs.newThread")}>
        <button
          type="button"
          aria-label={t("tabs.newThread")}
          data-new-thread-tab
          onClick={openNewTab}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-(--control-radius) text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <PlusIcon className="size-4" />
        </button>
      </Tip>
    </div>
  );
}
