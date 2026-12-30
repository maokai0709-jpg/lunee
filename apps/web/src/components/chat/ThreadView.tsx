import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CodeIcon,
  CopyIcon,
  CornerDownRightIcon,
  CornerLeftUpIcon,
  DownloadIcon,
  FolderOpenIcon,
  GitForkIcon,
  LockIcon,
  MessageCircleQuestionMarkIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  ScrollTextIcon,
  SquareArrowOutUpRightIcon,
  SquareTerminalIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentInfo, Team, ThreadSummary } from "~/api/types";
import { type Translate, useT } from "~/i18n";
import { tildePath } from "~/lib/format";
import { exportThreadAsMarkdown } from "~/lib/exportThread";
import { formatShortcut, useBinding } from "~/lib/keyboard";
import { isTeamThread, memberFor, mentionedMembers, withRecipient } from "~/lib/team";
import { cn, copyText } from "~/lib/utils";
import { type OpenThread, actions, canAskSide, useIsLocalDesktop, useStore } from "~/state/store";
import { rememberAgentOption, usePrefs } from "~/state/prefs";
import { errorMessage, toast } from "~/state/toast";
import { AgentIcon, useAgentName } from "../AgentIcon";
import { DeleteThreadDialog } from "../DeleteThreadDialog";
import { MobileSidebarButton } from "../Shell";
import { isQuickChatFolder, isScratchOrTempPath } from "~/lib/quickChats";
import { ThreadAutoDenyMenuItem, ThreadConnectionMenuItem, ThreadCopyMarkdownMenuItem, ThreadDeleteMenuItem, ThreadResumeMenuItem, ThreadUnreadMenuItem, toggleThreadArchive } from "../ThreadMenuActions";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemHint, MenuPopup, MenuSeparator, MenuTrigger, Tip } from "../ui/overlay";
import { Badge, Spinner, Switch } from "../ui/primitives";
import { useHeaderChromeClass, useWindowDragProps } from "../WindowChrome";
import { RpcFailure } from "~/api/protocol";
import { usePaneFocused } from "../splitPaneContext";
import { ThreadTabs } from "../ThreadTabs";
import { AgentModelPicker } from "./AgentModelPicker";
import { Composer } from "./Composer";
import { DelegatedTrack } from "./DelegatedTrack";
import { agentOptionsCacheKey, loadAgentOptions, useAllCachedAgentOptions } from "~/state/agentOptionsCache";
import { RequestItem } from "./Items";
import { SignInCard } from "./NewThread";
import { TeamBar } from "./TeamBar";
import { TeamDialog } from "./TeamDialog";
import { RecipientPicker, useTeamAgents } from "./TeamEditor";
import { sourceLabel } from "./sourceLabel";
import { Timeline, isPendingRequest } from "./Timeline";

let expandChildrenOnLoad = new URLSearchParams(location.search).get("expand") === "children";

const MAX_AUTO_RETRIES = 2;

export function ThreadView({ threadId, embedded = false }: { threadId: string; embedded?: boolean }) {
  const t = useT();
  const thread = useStore((s) => s.open[threadId]);
  const summary = useStore((s) => s.threads[threadId] ?? s.open[threadId]?.summary);
  const [failure, setFailure] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [autoRetries, setAutoRetries] = useState(0);
  const agent = useStore((s) => s.agents.find((a) => a.id === (summary?.agentId ?? threadId.split(":")[0])));

  useEffect(() => {
    setAutoRetries(0);
  }, [threadId]);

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

  const disconnected = failure instanceof RpcFailure && failure.code === "disconnected";
  const retryExhausted = disconnected && autoRetries >= MAX_AUTO_RETRIES;
  const connection = useStore((s) => s.connection);
  useEffect(() => {
    if (!disconnected || connection !== "open") return;
    if (autoRetries < MAX_AUTO_RETRIES) {
      setAutoRetries((n) => n + 1);
      setAttempt((n) => n + 1);
    }
  }, [disconnected, connection, autoRetries]);

  useEffect(() => {
    if (thread) setAutoRetries(0);
  }, [thread]);

  useEffect(() => {
    if (retryExhausted) actions.clearResumedThread(threadId);
  }, [retryExhausted, threadId]);

  // A member works in its multi-agent session; what it is told would be missing here.
  const teamId = summary?.parent && isTeamThread(summary.parent.threadId) ? summary.parent.threadId : null;
  useEffect(() => {
    if (teamId && !embedded) actions.navigate({ view: "thread", threadId: teamId }, true);
  }, [teamId, embedded]);
  const team = useStore((s) => s.teams[threadId]);

  const firstChild = useStore((s) => {
    if (!expandChildrenOnLoad) return undefined;
    for (const item of s.open[threadId]?.items ?? []) if (item.type === "tool_call" && item.childThreadIds[0]) return item.childThreadIds[0];
    return undefined;
  });
  useEffect(() => {
    if (!firstChild || !expandChildrenOnLoad) return;
    expandChildrenOnLoad = false;
    actions.openChildDrawer(firstChild);
  }, [firstChild]);

  const retry = () => {
    setAutoRetries(0);
    setAttempt((n) => n + 1);
  };

  const leaveThread = () => {
    actions.navigate({ view: "empty" }, true);
    if (!window.matchMedia?.("(min-width: 48rem)").matches) {
      useStore.setState({ mobileSidebarOpen: true });
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {embedded ? null : summary ? <ThreadHeader thread={thread} threadId={threadId} /> : <BareHeader loading={!failure} />}
        {failure && !thread ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-(--workspace-gutter) text-center text-sm text-muted-foreground">
            {needsAuth(failure) && agent ? (
              <SignInCard agent={agent} onDone={retry} />
            ) : disconnected && !retryExhausted ? (
              <span className="flex items-center gap-2">
                <Spinner className="size-3.5" />
                {t("thread.reconnecting")}
              </span>
            ) : retryExhausted ? (
              <>
                <span className="max-w-md">{t("thread.loadDisconnected")}</span>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button size="sm" variant="outline" onClick={retry}>
                    {t("common.retry")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={leaveThread}>
                    {t("thread.backToList")}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <span>{t("thread.notFound")}</span>
                {failure instanceof RpcFailure ? <span className="max-w-lg text-center text-xs">{failure.message}</span> : null}
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button size="sm" variant="outline" onClick={retry}>
                    {t("common.retry")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={leaveThread}>
                    {t("thread.backToList")}
                  </Button>
                </div>
              </>
            )}
          </div>
        ) : (
          <>
            <Timeline threadId={threadId} dockRequests isPrimary={!embedded} />
            <div className={cn("shrink-0 pb-[calc(0.75rem+env(safe-area-inset-bottom))]", embedded ? "px-2.5" : "px-(--workspace-gutter) sm:px-14")}>
              {thread ? (
                <>
                  <DockedRequests thread={thread} />
                  <DelegatedTrack summary={summary ?? thread.summary} />
                  {team ? (
                    <>
                      <TeamBar team={team} summary={summary ?? thread.summary} />
                      <TeamComposer thread={thread} team={team} />
                    </>
                  ) : isTeamThread(threadId) ? null : (
                    <ThreadComposer thread={thread} />
                  )}
                </>
              ) : null}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** Questions and approvals the agent is waiting on sit above the composer, outside the scroller,
 * so reading back through the thread never hides them. */
function DockedRequests({ thread }: { thread: OpenThread }) {
  const pending = useMemo(() => thread.items.filter(isPendingRequest), [thread.items]);
  const threadId = thread.summary.id;

  if (pending.length === 0) return null;
  return (
    <div className="mx-auto mb-2 flex max-h-[55vh] w-full max-w-(--chat-content-max-width) flex-col gap-2 overflow-y-auto">
      {pending.map((item) => (
        <div key={item.id} data-item-id={item.id} data-docked-request>
          <RequestItem item={item} threadId={threadId} />
        </div>
      ))}
    </div>
  );
}

function BareHeader({ loading }: { loading: boolean }) {
  const drag = useWindowDragProps();
  const chromeClass = useHeaderChromeClass("main");
  return (
    <header {...drag} className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 px-(--workspace-gutter)", chromeClass)}>
      <MobileSidebarButton />
      {loading ? <Spinner className="size-3.5 text-muted-foreground" /> : null}
    </header>
  );
}

function InlineTitle({ threadId, title, editing, onEditingChange }: { threadId: string; title: string; editing: boolean; onEditingChange: (editing: boolean) => void }) {
  const t = useT();
  const settled = useRef(false);
  useEffect(() => {
    if (editing) settled.current = false;
  }, [editing]);
  const finish = (value: string | null) => {
    if (settled.current) return;
    settled.current = true;
    const next = value?.trim();
    if (next && next !== title) void actions.updateThread(threadId, { title: next });
    onEditingChange(false);
  };
  if (editing) {
    return (
      <input
        autoFocus
        defaultValue={title}
        aria-label={t("thread.renameTitle")}
        data-no-drag
        onFocus={(event) => event.currentTarget.select()}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            finish(event.currentTarget.value);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            finish(null);
          }
        }}
        onBlur={(event) => finish(event.currentTarget.value)}
        className="-mx-1 h-6 min-w-0 flex-1 rounded-sm bg-transparent px-1 text-sm font-medium text-foreground outline-none ring-2 ring-ring/40"
      />
    );
  }
  return (
    <h1
      data-no-drag
      onDoubleClick={() => onEditingChange(true)}
      title={t("thread.renameDblClick")}
      className="min-w-0 cursor-default truncate text-sm font-medium text-foreground select-none"
    >
      {title}
    </h1>
  );
}

function useChildren(threadId: string) {
  const threads = useStore((s) => s.threads);
  return useMemo(() => Object.values(threads).filter((thread) => thread.parent?.threadId === threadId), [threads, threadId]);
}

function SubSessionsPill({ summary }: { summary: ThreadSummary }) {
  const t = useT();
  const children = useChildren(summary.id);
  const drawer = useStore((s) => s.rightDrawer);
  const count = Math.max(summary.childCount, children.length);
  if (count === 0 || isTeamThread(summary.id)) return null;
  const active =
    (drawer?.kind === "children" && drawer.parentId === summary.id) ||
    (drawer?.kind === "child" && children.some((child) => child.id === drawer.threadId));
  const running = children.some((child) => child.status === "running" || child.status === "awaiting_input");
  return (
    <Tip label={t("thread.subSessions", { n: count })}>
      <Button
        size="xs"
        variant="ghost-muted"
        aria-pressed={active}
        className={cn("tabular-nums", active && "bg-accent text-foreground")}
        onClick={() => {
          if (active) actions.closeDrawer();
          else if (count === 1 && children.length === 1) actions.openChildDrawer(children[0]!.id, summary.id);
          else actions.openChildrenDrawer(summary.id);
        }}
      >
        {running ? <Spinner className="size-3 text-info-foreground" /> : <CornerDownRightIcon />}
        {count}
      </Button>
    </Tip>
  );
}

function SidePill({ threadId }: { threadId: string }) {
  const t = useT();
  const count = useStore((s) => (s.open[threadId]?.sideAnswers.length ?? 0) + (s.sideQuestions[threadId]?.length ?? 0));
  const pending = useStore((s) => !!s.sideQuestions[threadId]?.some((entry) => entry.error === null));
  const active = useStore((s) => s.rightDrawer?.kind === "side");
  if (count === 0) return null;
  return (
    <Tip label={t("side.pill", { n: count })}>
      <Button
        size="xs"
        variant="ghost-muted"
        aria-pressed={active}
        aria-label={t("side.pill", { n: count })}
        className={cn("tabular-nums", active && "bg-accent text-foreground")}
        onClick={() => (active ? actions.closeDrawer() : actions.openSideDrawer())}
      >
        {pending ? <Spinner className="size-3 text-info-foreground" /> : <MessageCircleQuestionMarkIcon />}
        {count}
      </Button>
    </Tip>
  );
}
function OpenMenu({ cwd }: { cwd: string }) {
  const t = useT();
  return (
    <Menu>
      <Tip label={t("open.menu")}>
        <MenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label={t("open.menu")} />}>
          <SquareArrowOutUpRightIcon />
        </MenuTrigger>
      </Tip>
      <MenuPopup align="end" className="w-52">
        <MenuItem onClick={() => void actions.openExternal(cwd, "editor")}>
          <CodeIcon />
          {t("open.editor")}
        </MenuItem>
        <MenuItem onClick={() => void actions.openExternal(cwd, "terminal")}>
          <SquareTerminalIcon />
          {t("open.terminal")}
        </MenuItem>
        <MenuItem onClick={() => void actions.openExternal(cwd, "folder")}>
          <FolderOpenIcon />
          {t("open.folder")}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

function ThreadHeader({ thread, threadId }: { thread: OpenThread | undefined; threadId: string }) {
  const t = useT();
  const rawLogShortcut = formatShortcut(useBinding("rawLog"));
  const summary = useStore((s) => s.threads[threadId] ?? s.open[threadId]?.summary)!;
  const agent = useStore((s) => s.agents.find((a) => a.id === summary.agentId));
  const agentName = useAgentName(summary.agentId);
  const home = useStore((s) => s.app?.homeDir);
  const app = useStore((s) => s.app);
  const projects = useStore((s) => s.projects);
  const parent = useStore((s) => (summary.parent ? s.threads[summary.parent.threadId] : undefined));
  const local = useIsLocalDesktop();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const drag = useWindowDragProps();
  const chromeClass = useHeaderChromeClass("main");
  const cwd = summary.cwd?.trim() ? summary.cwd : null;
  const quickChat = isQuickChatFolder(cwd, projects, app);
  const idle = summary.status === "idle" || summary.status === "error";
  const source = summary.source !== "lunee" ? t("thread.from", { source: sourceLabel(summary, agent?.name, t) }) : null;

  useEffect(() => {
    if (cwd && !quickChat && idle) {
      void actions.refreshGitStatus(cwd);
      void actions.refreshWorktrees(cwd);
    }
  }, [cwd, quickChat, idle]);


  return (
    <header {...(editing ? undefined : drag)} className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 border-b border-foreground/[0.05] px-(--workspace-gutter) dark:border-white/[0.06]", chromeClass)}>
      <MobileSidebarButton />
      <ThreadTabs activeId={threadId} projectPath={cwd ?? null} quickChat={quickChat} />
      {editing ? (
        <div className="flex min-w-0 max-w-64 items-center gap-1.5" data-no-drag>
          <InlineTitle threadId={threadId} title={summary.title} editing={editing} onEditingChange={setEditing} />
        </div>
      ) : null}
      <div aria-hidden className="min-w-0 flex-1 self-stretch" />
      <div className="flex shrink-0 items-center gap-1">
        {!summary.resumable ? (
          <Tip label={t("thread.readOnlyHint", { agent: agent?.name ?? summary.agentId })}>
            <Badge variant="warning" data-no-drag>
              <LockIcon />
              <span className="max-sm:hidden">{t("thread.readOnly")}</span>
            </Badge>
          </Tip>
        ) : null}
        {summary.archived ? <Badge variant="secondary">{t("sidebar.archived")}</Badge> : null}
        <SidePill threadId={threadId} />
        <SubSessionsPill summary={summary} />
        <Tip label={t("editor.rightPanelTip")}>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t("editor.rightPanel")}
            onClick={() => {
              const cur = useStore.getState().rightDrawer;
              if (cur && ["changes", "files", "terminal", "preview"].includes(cur.kind)) actions.closeDrawer();
              else actions.reopenWorkspaceDrawer();
            }}
          >
            <PanelRightIcon />
          </Button>
        </Tip>
        {local && cwd ? <OpenMenu cwd={cwd} /> : null}
        <Menu>
          <MenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label={t("thread.more")} />}>
            <MoreHorizontalIcon />
          </MenuTrigger>
          <MenuPopup align="end" className="w-64">
            <MenuItem onClick={() => setEditing(true)}>
              <PencilIcon />
              {t("thread.rename")}
            </MenuItem>
            <MenuItem onClick={() => void actions.updateThread(threadId, { pinned: !summary.pinned })}>
              {summary.pinned ? <PinOffIcon /> : <PinIcon />}
              {summary.pinned ? t("thread.unpin") : t("thread.pin")}
            </MenuItem>
            <ThreadUnreadMenuItem thread={summary} />
            <MenuItem onClick={() => toggleThreadArchive(summary, t)}>
              {summary.archived ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
              {summary.archived ? t("thread.unarchive") : t("thread.archive")}
            </MenuItem>
            <ThreadResumeMenuItem thread={summary} cwd={cwd} />
            {agent?.capabilities.fork.whole && summary.resumable ? (
              <MenuItem disabled={!idle} onClick={() => void actions.forkThread(threadId)}>
                <GitForkIcon />
                {t("thread.fork")}
              </MenuItem>
            ) : null}
            {isTeamThread(threadId) ? (
              <MenuItem disabled>
                <GitForkIcon />
                <span className="flex min-w-0 flex-col">
                  {t("thread.fork")}
                  <MenuItemHint>{t("team.noFork")}</MenuItemHint>
                </span>
              </MenuItem>
            ) : null}
            <MenuItem onClick={actions.openRawDrawer}>
              <ScrollTextIcon />
              {t("thread.rawLog")}
              {rawLogShortcut ? <kbd className="ms-auto font-sans text-xs text-muted-foreground">{rawLogShortcut}</kbd> : null}
            </MenuItem>
            {parent ? (
              <MenuItem onClick={() => actions.navigate({ view: "thread", threadId: parent.id })}>
                <CornerLeftUpIcon />
                <span className="min-w-0 truncate">{t("thread.openParent")}</span>
              </MenuItem>
            ) : null}
            <MenuSeparator />
            {thread && thread.items.length > 0 ? (
              <>
                <ThreadCopyMarkdownMenuItem thread={summary} />
                <MenuItem
                  onClick={() => {
                    void exportThreadAsMarkdown(summary, agentName).catch((error) => toast.error(errorMessage(error)));
                  }}
                >
                  <DownloadIcon />
                  {t("thread.exportMarkdown")}
                </MenuItem>
                <MenuSeparator />
              </>
            ) : null}
            <MenuItem onClick={() => void copyText(summary.nativeId).then(() => toast.success(t("common.copied")))}>
              <CopyIcon />
              {t("thread.copyId")}
            </MenuItem>
            {cwd ? (
              <MenuItem onClick={() => void copyText(cwd).then(() => toast.success(t("common.copied")))}>
                <CopyIcon />
                {t("open.copyPath")}
              </MenuItem>
            ) : null}
            <ThreadAutoDenyMenuItem thread={summary} />
            <ThreadConnectionMenuItem thread={summary} />
            <ThreadDeleteMenuItem thread={summary} onDelete={() => setDeleting(true)} />
            {cwd || source ? (
              <>
                <MenuSeparator />
                <div className="flex flex-col gap-0.5 px-2 py-1.5 text-xs text-muted-foreground">
                  {source ? <span>{source}</span> : null}
                  {cwd ? <span className="font-mono text-[11px] break-all text-muted-foreground/80">{tildePath(cwd, home)}</span> : null}
                </div>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      </div>
      {deleting ? <DeleteThreadDialog thread={summary} onOpenChange={setDeleting} /> : null}
    </header>
  );
}

function ThreadComposer({ thread }: { thread: OpenThread }) {
  const paneFocused = usePaneFocused();
  const t = useT();
  const summary = useStore((s) => s.threads[thread.summary.id] ?? thread.summary);
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const optionsRevision = useStore((s) => s.optionsRevision);
  const agent = useMemo(() => agents.find((a) => a.id === summary.agentId), [agents, summary.agentId]);
  const app = useStore((s) => s.app);
  const projects = useStore((s) => s.projects);
  const bypassMemoryScope = usePrefs((s) => s.bypassMemoryScope);
  const cache = useAllCachedAgentOptions();
  const running = summary.status === "running" || summary.status === "awaiting_input";
  const [signIn, setSignIn] = useState(false);
  const [addingMember, setAddingMember] = useState(false);
  const teamAgents = useTeamAgents();
  const [pendingSwitch, setPendingSwitch] = useState<{
    agentId: string;
    modelOptionId?: string;
    modelValue?: string;
    modelLabel?: string;
    overrides: Record<string, string>;
    /** The message starts a session that works for this one instead of moving it to the agent. */
    delegate?: boolean;
    /** The delegated session works in a new Git worktree. */
    worktree?: boolean;
  } | null>(null);
  const delegating = !!pendingSwitch?.delegate;
  const isRepo = useStore((s) => !!summary.cwd && !!s.worktrees[summary.cwd]?.isRepo);

  useEffect(() => {
    setPendingSwitch(null);
  }, [summary.id]);

  const isEnabled = (id: string) => settings?.agents[id]?.enabled === true;
  const pickerAgents = useMemo(() => {
    const enabledInstalled = agents.filter((a) => isEnabled(a.id) && a.installed && !a.error);
    return enabledInstalled.length > 0 ? enabledInstalled : agents.filter((a) => isEnabled(a.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, settings]);

  const activeAgent = useMemo(
    () => (pendingSwitch ? agents.find((a) => a.id === pendingSwitch.agentId) : agent),
    [pendingSwitch, agents, agent],
  );
  const activeAgentId = pendingSwitch ? pendingSwitch.agentId : summary.agentId;
  const activeAgentName = activeAgent?.name ?? activeAgentId;

  const targetCached = pendingSwitch ? cache[agentOptionsCacheKey(pendingSwitch.agentId, summary.cwd)] : undefined;
  const activeOptions = useMemo(() => {
    if (!pendingSwitch) return thread.options;
    const base = targetCached?.options ?? [];
    return base.map((opt) => {
      if (opt.category === "model" && pendingSwitch.modelValue && opt.choices.some((c) => c.value === pendingSwitch.modelValue)) {
        return { ...opt, currentValue: pendingSwitch.modelValue };
      }
      const override = pendingSwitch.overrides[opt.id];
      if (override && opt.choices.some((c) => c.value === override)) {
        return { ...opt, currentValue: override };
      }
      return opt;
    });
  }, [pendingSwitch, targetCached, thread.options]);

  const activeModelOption = activeOptions.find((o) => o.category === "model");
  const canAskSideNow = useStore((s) => canAskSide(s, thread.summary.id));
  const sideQuestion =
    !pendingSwitch &&
    canAskSideNow &&
    !thread.commands.some((command) => command.name === "btw");
  const commands = useMemo(
    () =>
      pendingSwitch
        ? (targetCached?.commands ?? [])
        : sideQuestion
          ? [...thread.commands, { name: "btw", description: t("side.command"), inputHint: null }]
          : thread.commands,
    [pendingSwitch, targetCached, sideQuestion, thread.commands, t],
  );
  const needsSignIn = activeAgent && (signIn || activeAgent.auth.state === "required");
  const realProjectCwd =
    summary.cwd && !isScratchOrTempPath(summary.cwd) && !isQuickChatFolder(summary.cwd, projects, app) ? summary.cwd : null;

  const canSend = summary.resumable || !!pendingSwitch;

  const switchBanner = pendingSwitch ? (
    <div
      role="status"
      data-agent-switch-banner
      className="mb-1.5 flex items-center gap-2 rounded-lg border border-primary/30 bg-primary/8 px-2.5 py-1.5 text-xs text-foreground"
    >
      <AgentIcon agentId={pendingSwitch.agentId} className="size-3.5 shrink-0" />
      <span className={cn("min-w-0 flex-1", !delegating && "truncate")}>
        {t(delegating ? (pendingSwitch.worktree ? "delegate.bannerWorktree" : "delegate.banner") : "thread.switchAgentBanner", {
          agent: pendingSwitch.modelLabel ? (activeAgentName + " · " + pendingSwitch.modelLabel) : activeAgentName,
        })}
      </span>
      {delegating && isRepo ? (
        <label className="flex shrink-0 cursor-pointer items-center gap-1.5">
          {t("delegate.worktree")}
          <Switch
            checked={!!pendingSwitch.worktree}
            onCheckedChange={(worktree) => setPendingSwitch((cur) => (cur ? { ...cur, worktree } : cur))}
          />
        </label>
      ) : null}
      <button
        type="button"
        onClick={() => setPendingSwitch(null)}
        className="shrink-0 cursor-pointer rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        {t("common.cancel")}
      </button>
    </div>
  ) : null;

  return (
    <>
    {needsSignIn && activeAgent ? <SignInCard agent={activeAgent} onDone={() => setSignIn(false)} /> : null}
    <Composer
      draftKey={summary.id}
      threadId={summary.id}
      agentName={activeAgentName}
      cwd={summary.cwd}
      options={activeOptions}
      commands={commands}
      queue={pendingSwitch ? [] : thread.queue}
      hideModelOption
      banner={switchBanner}
      leading={
        <AgentModelPicker
          agents={pickerAgents.length > 0 ? pickerAgents : agents}
          activeAgentId={activeAgentId}
          activeOptions={activeOptions}
          activeModelOption={activeModelOption}
          activeModelValue={pendingSwitch ? pendingSwitch.modelValue : activeModelOption?.currentValue}
          activeModelLabel={pendingSwitch?.modelLabel}
          cwd={summary.cwd}
          disabled={running && !delegating}
          switchedBadge={!!pendingSwitch}
          onSelect={(selection) => {
            const changes = selection.optionChanges;
            if (selection.agentId === summary.agentId && !delegating) {
              setPendingSwitch(null);
              const modelOpt = thread.options.find((o) => o.category === "model" || o.id === selection.modelOptionId);
              const applyChanges = () => {
                if (!changes) return;
                for (const [optId, optVal] of Object.entries(changes)) {
                  const targetOpt = thread.options.find((o) => o.id === optId);
                  if (targetOpt && optVal !== targetOpt.currentValue) {
                    void actions.setOption(summary.id, targetOpt.id, optVal).then((applied) => {
                      if (!applied) return;
                      rememberAgentOption(
                        summary.agentId,
                        realProjectCwd,
                        targetOpt,
                        optVal,
                        undefined,
                        selection.modelValue ?? modelOpt?.currentValue,
                        bypassMemoryScope,
                      );
                    });
                  }
                }
              };
              if (modelOpt && selection.modelValue && selection.modelValue !== modelOpt.currentValue) {
                void actions.setOption(summary.id, modelOpt.id, selection.modelValue).then((applied) => {
                  if (!applied) return;
                  rememberAgentOption(summary.agentId, realProjectCwd, modelOpt, selection.modelValue!, undefined, selection.modelValue, bypassMemoryScope);
                  applyChanges();
                });
              } else {
                applyChanges();
              }
              return;
            }
            setPendingSwitch({
              agentId: selection.agentId,
              modelOptionId: selection.modelOptionId,
              modelValue: selection.modelValue,
              modelLabel: selection.modelLabel,
              overrides: changes ? { ...changes } : {},
              delegate: delegating,
              worktree: pendingSwitch?.worktree,
            });
            void loadAgentOptions(selection.agentId, summary.cwd, { revision: optionsRevision[selection.agentId] ?? 0 });
          }}
        />
      }
      onCancelQueued={(queueId) => void actions.cancelQueued(summary.id, queueId)}
      onOptionChange={(optionId, value) => {
        if (pendingSwitch) {
          setPendingSwitch((cur) => (cur ? { ...cur, overrides: { ...cur.overrides, [optionId]: value } } : cur));
          return;
        }
        const option = thread.options.find((entry) => entry.id === optionId);
        void actions.setOption(summary.id, optionId, value).then((applied) => {
          if (!option || !applied) return;
          const activeModel =
            option.category === "model" ? value : thread.options.find((entry) => entry.category === "model")?.currentValue;
          rememberAgentOption(summary.agentId, realProjectCwd, option, value, undefined, activeModel, bypassMemoryScope);
        });
      }}
      onSideQuestion={sideQuestion ? (question) => {
        actions.openSideDrawer();
        return !question || actions.askSide(summary.id, question);
      } : undefined}
      onSubmit={async (content) => {
        if (pendingSwitch) {
          const targetOptions: Record<string, string> = { ...pendingSwitch.overrides };
          const mOpt = activeModelOption;
          const mId = pendingSwitch.modelOptionId ?? mOpt?.id;
          if (mId && pendingSwitch.modelValue) {
            targetOptions[mId] = pendingSwitch.modelValue;
          }
          const target = pendingSwitch;
          await (target.delegate
            ? actions.delegate(summary.id, target.agentId, content, targetOptions, target.worktree)
            : actions.handoff(summary.id, target.agentId, content, targetOptions)
          ).catch((error: unknown) => {
            if (needsAuth(error)) setSignIn(true);
            throw error;
          });
          setPendingSwitch(null);
          return;
        }
        await actions.send(summary.id, content).catch((error: unknown) => {
          if (needsAuth(error)) setSignIn(true);
          throw error;
        });
      }}
      onDelegate={pendingSwitch ? undefined : () => {
        const target = pickerAgents.find((candidate) => candidate.id !== summary.agentId) ?? agent;
        if (!target) return;
        setPendingSwitch({ agentId: target.id, overrides: {}, delegate: true });
        if (summary.cwd) void actions.refreshWorktrees(summary.cwd);
        void loadAgentOptions(target.id, summary.cwd, { revision: optionsRevision[target.id] ?? 0 });
      }}
      onAddMember={pendingSwitch || running || summary.parent || !summary.resumable || teamAgents.length === 0 ? undefined : () => setAddingMember(true)}
      onStop={() => void actions.interrupt(summary.id)}
      running={running && !delegating}
      midTurnInput={activeAgent?.capabilities.midTurnInput}
      imageInput={activeAgent?.capabilities.imageInput ?? false}
      readOnly={!canSend}
      placeholder={canSend ? t(delegating ? "delegate.placeholder" : "composer.placeholder", { agent: activeAgentName }) : t("composer.readOnly")}
      usage={pendingSwitch ? undefined : thread.usage}
      agent={activeAgent}
      autoFocus={paneFocused}
    />
    {addingMember ? (
      <TeamDialog
        threadId={summary.id}
        cwd={summary.cwd}
        create
        initial={{ members: firstMembers(summary.agentId, teamAgents, t), rules: t("team.rules"), askEach: false }}
        onClose={() => setAddingMember(false)}
      />
    ) : null}
    </>
  );
}

/** The agent of the thread builds; the member that joins reviews. */
function firstMembers(agentId: string, agents: AgentInfo[], t: Translate) {
  const other = agents.find((entry) => entry.id !== agentId && entry.auth.state !== "required") ?? agents[0]!;
  return [memberFor("develop", agentId, t), memberFor("review", other.id, t)];
}

function TeamComposer({ thread, team }: { thread: OpenThread; team: Team }) {
  const t = useT();
  const paneFocused = usePaneFocused();
  const threadId = thread.summary.id;
  const summary = useStore((s) => s.threads[threadId] ?? thread.summary);
  const draft = useStore((s) => s.drafts[threadId]?.text ?? "");
  const agents = useStore((s) => s.agents);
  const [signIn, setSignIn] = useState(false);
  const running = summary.status === "running" || summary.status === "awaiting_input";
  const named = mentionedMembers(draft, team.members);
  const current = team.members.find((member) => member.id === team.current) ?? team.members[0]!;
  const recipient = named.length > 0 ? team.members[named[0]!]! : current;
  const agent = agents.find((entry) => entry.id === recipient.agentId);
  const agentName = agent?.name ?? recipient.agentId;
  const others = team.members.filter((member) => member.id !== current.id);
  const canHandOn = !running && !team.waiting && !draft.trim() && thread.items.at(-1)?.type === "turn_end";
  return (
    <>
      {agent && (signIn || agent.auth.state === "required") ? <SignInCard key={agent.id} agent={agent} onDone={() => setSignIn(false)} /> : null}
      {canHandOn ? (
        <div data-team-hand-on className="mx-auto mb-1.5 flex w-full max-w-(--chat-content-max-width) flex-wrap items-center gap-1 px-1">
          {others.map((member) => (
            <Button key={member.id} size="xs" variant="outline" onClick={() => void actions.sendText(threadId, t("team.continueText", { role: member.role }))}>
              <AgentIcon agentId={member.agentId} className="size-3" />
              {t("team.giveTo", { role: member.role })}
            </Button>
          ))}
        </div>
      ) : null}
      <Composer
        draftKey={threadId}
        threadId={threadId}
        agentName={agentName}
        cwd={summary.cwd}
        options={[]}
        commands={thread.commands}
        queue={thread.queue}
        members={team.members}
        sendBlocked={named.length > 1 ? t("team.oneAtATime") : null}
        leading={
          <RecipientPicker
            members={team.members}
            recipient={recipient}
            onPick={(member) => actions.updateDraft(threadId, (now) => ({ ...now, text: withRecipient(now.text, team.members, member) }))}
          />
        }
        below={named.length > 1 ? <span className="text-xs text-warning-foreground">{t("team.oneAtATime")}</span> : undefined}
        onCancelQueued={(queueId) => void actions.cancelQueued(threadId, queueId)}
        onOptionChange={() => undefined}
        onSubmit={async (content) => {
          await actions.send(threadId, content).catch((error: unknown) => {
            if (needsAuth(error)) setSignIn(true);
            throw error;
          });
        }}
        onStop={() => void actions.interrupt(threadId)}
        running={running}
        midTurnInput={recipient.id === current.id && agent?.capabilities.midTurnInput}
        imageInput={agent?.capabilities.imageInput ?? false}
        readOnly={!summary.resumable}
        placeholder={t("composer.placeholder", { agent: recipient.role })}
        agent={agent}
        autoFocus={paneFocused}
      />
    </>
  );
}

function needsAuth(error: unknown) {
  return error instanceof RpcFailure && (error.code === "auth_required" || /authenticat/i.test(error.message));
}
