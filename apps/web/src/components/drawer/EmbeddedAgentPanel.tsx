import { HistoryIcon, PlusIcon, XIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { normalizePathKey, relativeTime } from "~/lib/format";
import { cn } from "~/lib/utils";
import { useT } from "~/i18n";
import { useStore } from "~/state/store";
import { AgentIcon } from "../AgentIcon";
import { NewThread } from "../chat/NewThread";
import { ThreadView } from "../chat/ThreadView";
import { useNow } from "../hooks";
import { Menu, MenuItem, MenuPopup, MenuTrigger, Tip } from "../ui/overlay";

interface ChatTab {
  key: string;
  threadId: string | null;
}

/**
 * Full embedded agent chat panel for the right drawer (inspired by CodeBuddy's right pane):
 * - Inner tab strip ("New Chat" + open chat tabs) with close buttons
 * - "+" button to start a fresh chat tab without leaving the left editor
 * - History dropdown to reopen recent chats in the same workspace
 */
export function EmbeddedAgentPanel({ cwd, tabRoot }: { cwd: string | null; tabRoot: string }) {
  const t = useT();
  const now = useNow(30_000);
  const threads = useStore((s) => s.threads);
  const [tabs, setTabs] = useState<ChatTab[]>([{ key: "new-1", threadId: null }]);
  const [activeKey, setActiveKey] = useState<string>("new-1");
  const [seq, setSeq] = useState(2);

  const history = useMemo(() => {
    const cwdKey = normalizePathKey(cwd);
    return Object.values(threads)
      .filter((entry) => !entry.parent && !entry.archived && (!cwdKey || normalizePathKey(entry.cwd) === cwdKey))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 20);
  }, [threads, cwd]);

  const activeTab = tabs.find((entry) => entry.key === activeKey) ?? tabs[0]!;

  const addNewChat = () => {
    const existingEmpty = tabs.find((entry) => entry.threadId === null);
    if (existingEmpty) {
      setActiveKey(existingEmpty.key);
      return;
    }
    const key = `new-${seq}`;
    setSeq((n) => n + 1);
    setTabs((prev) => [...prev, { key, threadId: null }]);
    setActiveKey(key);
  };

  const openHistoryThread = (threadId: string) => {
    const existing = tabs.find((entry) => entry.threadId === threadId);
    if (existing) {
      setActiveKey(existing.key);
      return;
    }
    const key = `t-${threadId}`;
    setTabs((prev) => [...prev, { key, threadId }]);
    setActiveKey(key);
  };

  const closeTab = (tabKey: string) => {
    const idx = tabs.findIndex((entry) => entry.key === tabKey);
    if (idx === -1) return;
    if (tabs.length === 1) {
      const key = `new-${seq}`;
      setSeq((n) => n + 1);
      setTabs([{ key, threadId: null }]);
      setActiveKey(key);
      return;
    }
    const next = tabs.filter((entry) => entry.key !== tabKey);
    setTabs(next);
    if (activeKey === tabKey) {
      setActiveKey(next[Math.min(idx, next.length - 1)]!.key);
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center justify-between gap-1 border-b bg-muted/20 px-2">
        <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto no-scrollbar">
          {tabs.map((tab) => {
            const summary = tab.threadId ? threads[tab.threadId] : null;
            const title = summary?.title?.trim() || t("drawer.agent.newChat");
            const active = tab.key === activeTab.key;
            return (
              <div
                key={tab.key}
                className={cn(
                  "group/ctab relative flex h-6 max-w-40 shrink-0 items-center rounded-full px-2.5 text-xs transition-colors",
                  active ? "bg-background font-medium text-foreground shadow-xs" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  title={title}
                  onClick={() => setActiveKey(tab.key)}
                  className={cn(
                    "flex min-w-0 cursor-pointer items-center gap-1.5",
                    tabs.length > 1 && "group-hover/ctab:pe-4",
                  )}
                >
                  {summary ? <AgentIcon agentId={summary.agentId} className="size-3 shrink-0" /> : null}
                  <span className="truncate">{title}</span>
                </button>
                {tabs.length > 1 ? (
                  <button
                    type="button"
                    aria-label={t("tabs.close")}
                    onClick={(event) => {
                      event.stopPropagation();
                      closeTab(tab.key);
                    }}
                    className="pointer-events-none absolute inset-y-0 end-1 my-auto inline-flex size-4 cursor-pointer items-center justify-center rounded-full text-muted-foreground opacity-0 group-hover/ctab:pointer-events-auto group-hover/ctab:opacity-100 hover:bg-foreground/10 hover:text-foreground"
                  >
                    <XIcon className="size-3" />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Tip label={t("drawer.agent.newChat")}>
            <button
              type="button"
              aria-label={t("drawer.agent.newChat")}
              onClick={addNewChat}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <PlusIcon className="size-3.5" />
            </button>
          </Tip>
          <Menu>
            <Tip label={t("drawer.agent.history")}>
              <MenuTrigger
                render={
                  <button
                    type="button"
                    aria-label={t("drawer.agent.history")}
                    className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                  />
                }
              >
                <HistoryIcon className="size-3.5" />
              </MenuTrigger>
            </Tip>
            <MenuPopup align="end" side="bottom" className="max-h-72 w-64 overflow-y-auto">
              {history.length === 0 ? (
                <div className="px-2 py-2 text-xs text-muted-foreground">{t("palette.empty")}</div>
              ) : (
                history.map((entry) => (
                  <MenuItem key={entry.id} onClick={() => openHistoryThread(entry.id)} className="gap-2">
                    <AgentIcon agentId={entry.agentId} className="size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{entry.title || t("drawer.agent.newChat")}</span>
                    <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{relativeTime(entry.updatedAt, t, now)}</span>
                  </MenuItem>
                ))
              )}
            </MenuPopup>
          </Menu>
        </div>
      </div>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {activeTab.threadId ? (
          <ThreadView key={activeTab.threadId} threadId={activeTab.threadId} embedded />
        ) : (
          <NewThread
            key={activeTab.key}
            projectPath={cwd}
            agentId={null}
            tabRoot={tabRoot}
            embedded
            onStarted={(threadId) => {
              setTabs((prev) => prev.map((entry) => (entry.key === activeTab.key ? { ...entry, threadId } : entry)));
            }}
          />
        )}
      </div>
    </div>
  );
}
