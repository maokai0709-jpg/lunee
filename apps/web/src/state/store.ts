import { addAttachment, attachmentBlock, AttachmentError, readAttachment, removeAttachment } from "~/api/attachments";
import { create } from "zustand";
import { authApi, client } from "~/api/client";
import { type ConnectionStatus, RpcFailure } from "~/api/protocol";
import { getSession, pairedDraftStorageKey } from "~/api/session";
import type {
  AgentInfo,
  AppInfo,
  ConfigOption,
  ContentBlock,
  GitStatusResult,
  Item,
  OpenTarget,
  Project,
  ProjectScript,
  QueuedMessage,
  RemoteStatus,
  StorageStatus,
  RequestResolution,
  RewindFilesResult,
  ServerEvent,
  Settings,
  SideAnswer,
  SlashCommand,
  ThreadEvent,
  ThreadOpenResult,
  ThreadSummary,
  ThreadUsage,
  UpdateCheckResult,
  VoiceStatus,
  WorktreesResult,
  Team,
  TeamSetup,
} from "~/api/types";
import { translate } from "~/i18n";
import { getDesktopChrome, isLocalDesktopShell, subscribeDesktopChrome } from "~/lib/desktopChrome";
import { type EditorLocation, editorLocation, readFolder } from "~/lib/editorLocation";
import { basename, normalizePathKey, samePath } from "~/lib/format";
import { syncPush } from "~/lib/push";
import { insertBlock } from "~/lib/quote";
import { emitLspExit, emitLspMessage } from "./lspBus";
import { emitTerminalExit, emitTerminalOutput } from "./terminalBus";
import { isTeamThread, TEAM_AGENT_ID } from "~/lib/team";
import { randomId } from "~/lib/utils";
import {
  type NotificationKind,
  computeBadgeState,
  hasPopup,
  hasSound,
  playNotificationChime,
  resolvedNotificationSettings,
  setBrowserBadge,
  unlockNotificationAudio,
} from "~/lib/notifications";
import { addTabToGroup, connectPrefs, getTabGroups, removeThreadFromGroups, replaceTabInGroups, type Filters, flushPrefs, getPrefs, getStoredUnreadCompleted, type PrefsData, resolvedLanguage, sanitizeFilters, savePrefs, saveUnreadCompleted, setSidebarCollapsed, usePrefs } from "./prefs";
import { type DraftAttachment, joinDrafts, keepRecentDrafts, MAX_LOCAL_DRAFT_BYTES, MAX_LOCAL_DRAFTS, MAX_LOCAL_DRAFTS_TOTAL_BYTES, readStoredDraft, storeDraft, type StoredDraft as DraftRecord, storedEntryBytes } from "./draftStorage";
import { clearEditorDrafts, hasEditorDrafts } from "./editorDrafts";
import { DRAFT_TAB, findPane, isSplit, listPanes, loadSplitLayouts, moveTab, reconcile, removeTab, replaceTab, resizeSplit, saveSplitLayouts, type SplitLayout, splitPane, type SplitSide, tabAfterClose, type TabKey } from "./splitLayout";
import { findGroupRoot, getGroupTabs, moveTabs, type TabGroupsMap, tabsLostWith } from "./tabGroups";
import { type EditorTab, loadEditorTabs, loadLastDockTab, loadTerminalTabs, saveEditorTabs, saveLastDockTab, saveTerminalTabs, type TerminalTab } from "./tabStorage";
import { hasUnseenFailure, isBusy, needsThreadAttention, threadAttention } from "./threadState";
import { forgetQuestionProgress } from "~/components/chat/questionProgress";
import { omittedBody } from "~/components/chat/subagent";
import { isQuickChatFolder } from "~/lib/quickChats";
import { errorMessage, toast } from "./toast";

export { hasUnseenFailure, needsThreadAttention, threadAttention };

interface HistoryPage {
  items: Item[];
  hasMore: boolean;
}

export interface OpenThread {
  history?: HistoryPage;
  loadingNewer?: boolean;
  summary: ThreadSummary;
  items: Item[];
  hasMore: boolean;
  seq: number;
  options: ConfigOption[];
  commands: SlashCommand[];
  usage: ThreadUsage;
  queue: QueuedMessage[];
  sideAnswers: SideAnswer[];
  scrollSignal: number;
  loadingOlder: boolean;
}

interface Draft {
  text: string;
  attachments: DraftAttachment[];
  mentioned: string[];
  files: string[];
}

/** A message that left the composer and has not reached its agent yet. */
export interface Outgoing {
  id: string;
  draft: Draft;
  since: number;
  /** `delivered` messages stay until the agent reports them as part of the thread. */
  stage: "uploading" | "requested" | "delivered";
  /** The agent has to start first. */
  starting: boolean;
  /** The last user message before this one, or null when a running turn or the queue takes it. */
  after: number | null;
}

interface SendAttempt {
  id: string;
  target: string;
  restored?: boolean;
}

type StoredDraft = DraftRecord<SendAttempt>;

/** Why the composer warns about a draft: it will not survive a restart, or some images did not. */
export type DraftNotice = "notKept" | "imagesLost";

export const emptyDraft: Draft = { text: "", attachments: [], mentioned: [], files: [] };

export function newDraftKey(cwd: string | null) {
  const path = normalizePathKey(cwd);
  return path ? `new/${path}` : "new";
}

const isFinalRejection = (error: unknown): error is AttachmentError =>
  error instanceof AttachmentError && (error.reason === "tooLarge" || error.reason === "notImage");

export function attachmentErrorMessage(error: unknown) {
  const keys = { tooLarge: "composer.imageTooLarge", notImage: "composer.imageType", network: "composer.imageUpload" } as const;
  if (!(error instanceof AttachmentError) || !(error.reason in keys)) return errorMessage(error);
  return translate(resolvedLanguage(usePrefs.getState().language), keys[error.reason as keyof typeof keys]);
}

let attachmentSeq = 0;
export const nextAttachmentId = () => ++attachmentSeq;

let sideQuestionSeq = 0;

export type Route =
  | { view: "empty" }
  | { view: "thread"; threadId: string }
  | { view: "new"; projectPath: string | null; agentId: string | null; tabRoot?: string | null }
  | { view: "terminal"; tabRoot: string; terminalId: string; cwd: string }
  | { view: "editor"; tabRoot: string; editorId: string; cwd: string }
  | { view: "settings"; section: SettingsSection };

export type SettingsSection = "general" | "threads" | "appearance" | "notifications" | "keyboard" | "agents" | "usage" | "voice" | "remote" | "storage" | "about";

export const SETTINGS_SECTIONS: readonly SettingsSection[] = ["general", "threads", "appearance", "notifications", "keyboard", "agents", "usage", "voice", "remote", "storage", "about"];

export type RightDrawer =
  | { kind: "raw" }
  | { kind: "changes" }
  | { kind: "files" }
  | { kind: "terminal" }
  | { kind: "children"; parentId: string }
  | { kind: "child"; threadId: string; fromParentId?: string }
  | { kind: "preview"; cwd: string; path: string; line?: number }
  | { kind: "side" };

/** Find within the primary thread view. Opened by Ctrl+F or a search result. */
export interface ThreadFind {
  threadId: string;
  query: string;
  /** Message to land on first, from a search result. */
  target: string | null;
  /** Bumped by each open so an already open bar refocuses and selects its query. */
  focus: number;
}

/** A side question without an answer. The core keeps the answered ones. */
export interface SideQuestion {
  id: number;
  question: string;
  /** Null while the agent is answering. */
  error: string | null;
}

export interface LightboxImage {
  src: string;
  alt?: string;
  filename?: string;
  revokeOnClose?: boolean;
}

interface State {
  connection: ConnectionStatus;
  /** A release or reload request that asks first when background processes are running. */
  detachPrompt: {
    threadId: string;
    kind?: "background" | "reload";
    message: string;
    /** Set when something else than a release is waiting for the answer. */
    answer?: (proceed: boolean) => void;
  } | null;
  app: AppInfo | null;
  agents: AgentInfo[];
  agentsLoading: boolean;
  /** Bumped when the core finds an agent now offers other options than it returned from cache. */
  optionsRevision: Record<string, number>;
  projects: Project[];
  settings: Settings | null;
  threads: Record<string, ThreadSummary>;
  /** Members and handoffs of multi-agent sessions, by thread ID. */
  teams: Record<string, Team>;
  threadsLoaded: boolean;
  /** Threads whose session is being resumed on request. */
  attaching: Record<string, true>;
  open: Record<string, OpenThread>;
  remote: RemoteStatus | null;
  storage: StorageStatus | null;
  route: Route;
  terminalTabs: Record<string, TerminalTab[]>;
  editorTabs: Record<string, EditorTab[]>;
  /** Sidebar items shown in more than one pane, by group root. */
  splitLayouts: Record<string, SplitLayout>;
  filters: Filters;
  projectExpanded: Record<string, boolean>;
  rightDrawer: RightDrawer | null;
  lightbox: LightboxImage | null;
  paletteOpen: boolean;
  paletteArchived: boolean;
  find: ThreadFind | null;
  mobileSidebarOpen: boolean;
  drafts: Record<string, Draft>;
  outgoing: Record<string, Outgoing>;
  unconfirmedDrafts: Record<string, boolean>;
  draftNotices: Record<string, DraftNotice>;
  sideQuestions: Record<string, SideQuestion[]>;
  /** Unsent text in each thread's side question box. */
  sideDrafts: Record<string, string>;
  authLost: boolean;
  /** Cursor of the newest-first list; null when everything is loaded. */
  threadsCursor: string | null;
  /** Per project: undefined = not paged yet, null = all of it loaded, string = more after this. */
  projectCursors: Record<string, string | null>;
  loadingMore: boolean;
  /** Threads that finished while the user was looking elsewhere; cleared when the thread is opened. */
  unreadCompleted: Record<string, boolean>;
  /** Read-only Git summary per working directory, fetched when a thread opens or a turn ends. */
  gitStatus: Record<string, GitStatusResult>;
  /** Why the latest read of a folder's Git status failed; `gitStatus` keeps the one before it. */
  gitStatusErrors: Record<string, string>;
  /** Read-only list of Git worktrees per working directory. */
  worktrees: Record<string, WorktreesResult>;
  voice: VoiceStatus | null;
  voiceProgress: { stage: string; downloadedBytes: number; totalBytes: number; done: boolean; error: string | null } | null;
  updateCheck: UpdateCheckResult | null;
  updateChecking: boolean;
  updateInstalling: boolean;
  updateConfirm: string | null;
  updateProgress: { stage: string; downloadedBytes: number; totalBytes: number | null; done: boolean; error: string | null } | null;
}

export function routeFromLocation(): Route {
  const path = location.pathname.replace(/\/+$/, "");
  const query = new URLSearchParams(location.search);
  const thread = /^\/t\/(.+)$/.exec(path);
  if (thread) return { view: "thread", threadId: decodeURIComponent(thread[1]!) };
  if (path === "/new") return { view: "new", projectPath: query.get("project"), agentId: query.get("agent"), tabRoot: query.get("tabRoot") };
  const settings = /^\/settings(?:\/(\w+))?$/.exec(path);
  if (settings) {
    const section = (settings[1] ?? "general") as SettingsSection;
    return { view: "settings", section: SETTINGS_SECTIONS.includes(section) ? section : "general" };
  }
  return { view: "empty" };
}

function routeToUrl(route: Route) {
  const keep = new URLSearchParams(location.search);
  for (const key of ["project", "agent", "tabRoot"]) keep.delete(key);
  let path = "/";
  if (route.view === "thread") path = `/t/${encodeURIComponent(route.threadId)}`;
  if (route.view === "terminal" || route.view === "editor") path = `/t/${encodeURIComponent(route.tabRoot)}`;
  if (route.view === "settings") path = `/settings/${route.section}`;
  if (route.view === "new") {
    path = "/new";
    if (route.projectPath) keep.set("project", route.projectPath);
    if (route.agentId) keep.set("agent", route.agentId);
    if (route.tabRoot) keep.set("tabRoot", route.tabRoot);
  }
  const search = keep.toString();
  return `${path}${search ? `?${search}` : ""}`;
}

interface DesktopRecovery {
  threadId: string | null;
  drafts: Record<string, StoredDraft>;
}

let recovery: DesktopRecovery | undefined;
let saving = Promise.resolve();
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function saveRecovery(immediate = false) {
  clearTimeout(saveTimer);
  const flush = () => {
    saveTimer = undefined;
    saving = saving.then(async () => {
      await window.__TAURI_INTERNALS__!.invoke!("desktop_recovery", { update: recovery });
    }).catch((error) => { toast.error(errorMessage(error)); });
  };
  if (immediate) flush();
  else saveTimer = setTimeout(flush, 350);
}

function normalizeDesktopRecovery(raw: unknown): DesktopRecovery | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const threadId = typeof record.threadId === "string" && record.threadId.trim() ? record.threadId : null;
  const drafts = record.drafts && typeof record.drafts === "object" && !Array.isArray(record.drafts)
    ? (record.drafts as Record<string, StoredDraft>)
    : {};
  return { threadId, drafts };
}

export async function loadDesktopRecovery() {
  if (!getDesktopChrome().embeddedCore || !isLocalDesktopShell() || !window.__TAURI_INTERNALS__?.invoke) return;
  try {
    const raw = await window.__TAURI_INTERNALS__.invoke("desktop_recovery", { update: null });
    const saved = normalizeDesktopRecovery(raw);
    recovery = saved ?? { threadId: storedLastThread(), drafts: {} };
    if (!saved) {
      try {
        const drafts = JSON.parse(localStorage.getItem(LOCAL_DRAFTS_KEY) ?? "{}");
        if (drafts && typeof drafts === "object" && !Array.isArray(drafts)) recovery.drafts = drafts;
      } catch {
        recovery.drafts = {};
      }
    }
    const route = launchRoute();
    set({ route });
    const flush = () => { if (saveTimer) saveRecovery(true); };
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);
    window.addEventListener("blur", flush);
    if (!saved && (recovery.threadId || Object.keys(recovery.drafts).length)) {
      await window.__TAURI_INTERNALS__.invoke("desktop_recovery", { update: recovery });
      try {
        localStorage.removeItem(LOCAL_DRAFTS_KEY);
        localStorage.removeItem(LAST_THREAD_KEY);
      } catch {
        // The desktop copy is already durable.
      }
    }
  } catch (error) {
    toast.error(errorMessage(error));
    set({ route: launchRoute() });
  }
}

const LAST_THREAD_KEY = "lunee:last-thread";
/** The thread reopened at launch until it has loaded once. */
let resumedThreadId: string | null = null;
/** Set when the app launched in a hidden window; the thread is reopened once someone looks, so a
 * login launch does not wake its agent. */
let deferredResume: string | null = null;

function storedLastThread() {
  try {
    return localStorage.getItem(LAST_THREAD_KEY);
  } catch {
    return null;
  }
}

/** A launch at the root reopens the thread this browser had open last. The fragment stays: the
 * sign-in token and pairing code are read from it after the store is created. */
function launchRoute(): Route {
  const route = routeFromLocation();
  const last = recovery ? recovery.threadId : storedLastThread();
  if (route.view !== "empty" || !last) return route;
  if (document.hidden) {
    deferredResume = last;
    document.addEventListener("visibilitychange", resumeDeferred);
    return route;
  }
  resumedThreadId = last;
  const resumed: Route = { view: "thread", threadId: last };
  history.replaceState(null, "", `${routeToUrl(resumed)}${location.hash}`);
  return resumed;
}

function resumeDeferred() {
  if (document.hidden) return;
  document.removeEventListener("visibilitychange", resumeDeferred);
  const threadId = deferredResume;
  deferredResume = null;
  if (!threadId || get().route.view !== "empty") return;
  resumedThreadId = threadId;
  actions.navigate({ view: "thread", threadId }, true);
}

function rememberRoute(route: Route) {
  deferredResume = null;
  if (route.view === "settings") return;
  const threadId = route.view === "thread" ? route.threadId : null;
  if (resumedThreadId !== threadId) resumedThreadId = null;
  if (recovery) {
    recovery.threadId = threadId;
    saveRecovery(true);
    return;
  }
  try {
    if (threadId) localStorage.setItem(LAST_THREAD_KEY, threadId);
    else localStorage.removeItem(LAST_THREAD_KEY);
  } catch {
    // Without persistent storage every launch starts at the start page.
  }
}

/** A thread reopened at launch that no longer exists gives way to the start page without an error. */
function abandonResume(threadId: string, error: unknown) {
  if (resumedThreadId !== threadId || !(error instanceof RpcFailure && error.code === "not_found")) return false;
  resumedThreadId = null;
  const route = get().route;
  if (route.view === "thread" && route.threadId === threadId) actions.navigate({ view: "empty" }, true);
  return true;
}

function initialDrawer(panel: string | null): RightDrawer | null {
  if (panel === "raw") return { kind: "raw" };
  if (panel === "changes") return { kind: "changes" };
  return null;
}

function defaultEditorTitle(lang: ReturnType<typeof resolvedLanguage>, num: number) {
  return num === 1 ? translate(lang, "editor.tabTitle") : translate(lang, "editor.tabTitleN", { n: num });
}

export const useStore = create<State>(() => ({
  connection: "connecting",
  detachPrompt: null,
  app: null,
  agents: [],
  agentsLoading: true,
  optionsRevision: {},
  projects: [],
  settings: null,
  threads: {},
  threadsLoaded: false,
  attaching: {},
  open: {},
  remote: null,
  storage: null,
  route: getDesktopChrome().embeddedCore ? routeFromLocation() : launchRoute(),
  terminalTabs: loadTerminalTabs(),
  editorTabs: loadEditorTabs(),
  splitLayouts: loadSplitLayouts(),
  filters: sanitizeFilters(getPrefs().filters),
  projectExpanded: getPrefs().projectExpanded ?? {},
  rightDrawer: initialDrawer(new URLSearchParams(location.search).get("panel")),
  lightbox: null,
  paletteOpen: new URLSearchParams(location.search).get("palette") === "1",
  paletteArchived: false,
  find: null,
  mobileSidebarOpen: new URLSearchParams(location.search).get("sidebar") === "1",
  drafts: {},
  outgoing: {},
  teams: {},
  unconfirmedDrafts: {},
  draftNotices: {},
  sideQuestions: {},
  sideDrafts: {},
  authLost: false,
  threadsCursor: null,
  projectCursors: {},
  loadingMore: false,
  unreadCompleted: getStoredUnreadCompleted(),
  gitStatus: {},
  gitStatusErrors: {},
  worktrees: {},
  voice: null,
  voiceProgress: null,
  updateCheck: null,
  updateChecking: false,
  updateInstalling: false,
  updateConfirm: null,
  updateProgress: null,
}));

const set = useStore.setState;
const get = useStore.getState;

export function timelineThread(thread: OpenThread | undefined) {
  return thread?.history ? { ...thread, ...thread.history } : thread;
}

function sortItems(items: Item[]) {
  return items.sort((a, b) => a.ordinal - b.ordinal);
}

function upsertItem(items: Item[], item: Item) {
  const index = items.findIndex((existing) => existing.id === item.id);
  if (index < 0) return sortItems([...items, item]);
  const next = items.slice();
  next[index] = item;
  return next;
}

/** Items per history request. Tool bodies stay behind (`collapsed`), so a page is small. */
const HISTORY_PAGE = 500;
/** Loaded items per thread. Past the limit older pages open a detached window over history. */
const MAX_LOADED = 4000;
const MAX_WINDOW = MAX_LOADED - HISTORY_PAGE;

/** Tool bodies read at once. The core refuses every request past its limit per connection, so a file
 * edited hundreds of times must not use it up. */
const TOOL_BODY_READS = 4;
const toolBodies = new Map<string, Promise<void>>();

function patchOpen(threadId: string, patch: (thread: OpenThread) => Partial<OpenThread>) {
  const thread = get().open[threadId];
  if (!thread) return;
  set({ open: { ...get().open, [threadId]: { ...thread, ...patch(thread) } } });
}

const ACTIVE_ORDER = { input: 0, error: 1, running: 2 };

function activeOrder(thread: ThreadSummary) {
  const attention = threadAttention(thread);
  return attention ? ACTIVE_ORDER[attention] : 9;
}

/** Whether a thread takes side questions right now: a resumable thread whose agent has them. */
export function canAskSide(state: Pick<State, "threads" | "open" | "agents">, threadId: string) {
  const summary = state.threads[threadId] ?? state.open[threadId]?.summary;
  return !!summary?.resumable && !summary.archived && !!state.agents.find((agent) => agent.id === summary.agentId)?.capabilities.sideQuestion;
}

type SplitState = Pick<State, "route" | "splitLayouts" | "terminalTabs" | "editorTabs" | "threads">;

function tabOfRoute(route: Route): { owner: string; key: TabKey } | null {
  if (route.view === "thread") return { owner: route.threadId, key: `thread:${route.threadId}` };
  if (route.view === "terminal") return { owner: route.tabRoot, key: `terminal:${route.terminalId}` };
  if (route.view === "editor") return { owner: route.tabRoot, key: `editor:${route.editorId}` };
  if (route.view === "new" && route.tabRoot) return { owner: route.tabRoot, key: DRAFT_TAB };
  return null;
}

/** The panes of the sidebar item the route is in, or null for pages without tabs. */
export function splitLayoutOf(state: SplitState, groups: TabGroupsMap): { tabRoot: string; layout: SplitLayout } | null {
  const tab = tabOfRoute(state.route);
  if (!tab) return null;
  const tabRoot = findGroupRoot(groups, tab.owner);
  const keys = [
    ...getGroupTabs(groups, tabRoot)
      // A terminal opened from a folder has that folder as its root, which is no thread.
      .filter((id) => !/^(?:[\\/~]|[a-z]:[\\/])/i.test(id))
      .map((id) => `thread:${id}`),
    ...(state.terminalTabs[tabRoot] ?? []).map((entry) => `terminal:${entry.id}`),
    ...(state.editorTabs[tabRoot] ?? []).map((entry) => `editor:${entry.id}`),
  ];
  const saved = state.splitLayouts[tabRoot] ?? Object.values(state.splitLayouts).find((layout) => findPane(layout, `thread:${tabRoot}`));
  const layout = reconcile(saved, keys, tab.key);
  const { route } = state;
  return { tabRoot, layout: route.view === "new" ? { ...layout, draft: { projectPath: route.projectPath, agentId: route.agentId } } : layout };
}

export function routeForTab(state: Omit<SplitState, "splitLayouts">, tabRoot: string, layout: SplitLayout, key: TabKey): Route {
  if (tabOfRoute(state.route)?.key === key) return state.route;
  const id = key.slice(key.indexOf(":") + 1);
  if (key.startsWith("terminal:")) return { view: "terminal", tabRoot, terminalId: id, cwd: state.terminalTabs[tabRoot]?.find((tab) => tab.id === id)?.cwd ?? "" };
  if (key.startsWith("editor:")) return { view: "editor", tabRoot, editorId: id, cwd: state.editorTabs[tabRoot]?.find((tab) => tab.id === id)?.cwd ?? "" };
  if (key === DRAFT_TAB) return { view: "new", projectPath: layout.draft?.projectPath ?? state.threads[tabRoot]?.cwd ?? null, agentId: layout.draft?.agentId ?? null, tabRoot };
  return { view: "thread", threadId: id };
}

const currentSplit = () => splitLayoutOf(get(), getTabGroups());

function keepSplit(tabRoot: string, layout: SplitLayout) {
  const { [tabRoot]: previous, ...rest } = get().splitLayouts;
  // A layout found under an old root moves with the thread it holds.
  for (const [root, entry] of Object.entries(rest)) if (findPane(entry, `thread:${tabRoot}`)) delete rest[root];
  if (!isSplit(layout)) {
    if (!previous && Object.keys(rest).length === Object.keys(get().splitLayouts).length) return;
    saveSplitLayouts(rest);
    set({ splitLayouts: rest });
    return;
  }
  if (JSON.stringify(previous) === JSON.stringify(layout)) return;
  const splitLayouts = { ...rest, [tabRoot]: layout };
  saveSplitLayouts(splitLayouts);
  set({ splitLayouts });
}

/** Records what the route and tab lists did to the open sidebar item's panes. Waits for the lists, so a slow start never drops panes. */
function syncSplit() {
  if (!get().threadsLoaded) return;
  const split = currentSplit();
  if (split) keepSplit(split.tabRoot, split.layout);
}

function showSplit(tabRoot: string, layout: SplitLayout) {
  const key = listPanes(layout.root).find((pane) => pane.id === layout.focused)!.active;
  const route = routeForTab(get(), tabRoot, layout, key);
  keepSplit(tabRoot, layout);
  if (route !== get().route) actions.navigate(route, true);
}

/** Keeps a tab in its pane when its id changes. */
function renameSplitTab(from: TabKey, to: TabKey, tabRoot?: string) {
  const splitLayouts = { ...get().splitLayouts };
  for (const [root, layout] of Object.entries(splitLayouts)) {
    if ((tabRoot === undefined || root === tabRoot) && findPane(layout, from)) splitLayouts[root] = replaceTab(layout, from, to);
  }
  return splitLayouts;
}

/** Whether a pane is large enough to be cut in two. */
function paneFits(paneId: string, side: SplitSide) {
  const box = document.querySelector(`[data-split-pane="${CSS.escape(paneId)}"]`)?.getBoundingClientRect();
  if (!box) return false;
  return side === "left" || side === "right" ? box.width >= 2 * MIN_PANE_WIDTH : box.height >= 2 * MIN_PANE_HEIGHT;
}

const MIN_PANE_WIDTH = 280;
const MIN_PANE_HEIGHT = 200;

/** Threads on screen: the open one and, on a wide window, those in the panes beside it. */
function visibleThreads(): string[] {
  const { route } = get();
  const split = matchMedia("(min-width: 48rem)").matches ? currentSplit() : null;
  if (split) return listPanes(split.layout.root).flatMap((pane) => (pane.active.startsWith("thread:") ? [pane.active.slice("thread:".length)] : []));
  return route.view === "thread" ? [route.threadId] : [];
}

function isThreadVisible(threadId: string) {
  return !document.hidden && visibleThreads().includes(threadId);
}

function alertThread(thread: ThreadSummary, kind: NotificationKind, key: "notify.finished" | "notify.needsInput" | "notify.failed") {
  const { app, settings } = get();
  const notif = resolvedNotificationSettings(settings);
  if (hasSound(notif.mode)) void playNotificationChime(kind, notif.sound);
  if (!app || app.remoteClient || !hasPopup(notif.mode)) return;
  const lang = resolvedLanguage(usePrefs.getState().language);
  const title = notif.hidePreview ? translate(lang, "app.name") : thread.title;
  const body = notif.hidePreview ? translate(lang, "notify.hiddenBody") : translate(lang, key);
  void client()
    .request("app.notify", { title, body, threadId: thread.id })
    .catch(() => undefined);
}

function noticeCompletion(thread: ThreadSummary) {
  if (!get().threadsLoaded || thread.parent || isExcludedCodexThread(thread)) return;
  const current = get().threads[thread.id] ?? get().open[thread.id]?.summary;
  if (thread.archived || current?.archived) return;
  const notif = resolvedNotificationSettings(get().settings);
  const visible = isThreadVisible(thread.id);
  if (!visible && !get().unreadCompleted[thread.id]) setUnread(thread.id);
  if (notif.onComplete && (!notif.backgroundOnly || !visible)) {
    alertThread(thread, "complete", "notify.finished");
  }
}

function noticeTransitions(threads: ThreadSummary[]) {
  if (!get().threadsLoaded) return;
  const notif = resolvedNotificationSettings(get().settings);
  for (const thread of threads) {
    const before = get().threads[thread.id] ?? get().open[thread.id]?.summary;
    if (thread.parent && isTeamThread(thread.parent.threadId)) continue;
    if (!before || before.status === thread.status || (thread.parent && thread.status !== "awaiting_input")) continue;
    const visible = isThreadVisible(thread.id);
    const shouldAlert = !notif.backgroundOnly || !visible;
    if (thread.status === "awaiting_input") {
      if (notif.onInput && shouldAlert) alertThread(thread, "input", "notify.needsInput");
    } else if (hasUnseenFailure(thread)) {
      if (notif.onError && shouldAlert) alertThread(thread, "error", "notify.failed");
    }
  }
}

/** The open thread the user marked unread. It stays marked until they leave it and come back. */
let keptUnread: string | null = null;

function setUnread(threadId: string) {
  badgeClearedOnFocus = false;
  const unreadCompleted = { ...get().unreadCompleted, [threadId]: true };
  set({ unreadCompleted });
  saveUnreadCompleted(unreadCompleted);
}

function clearUnread(threadId: string) {
  if (keptUnread === threadId) keptUnread = null;
  if (!get().unreadCompleted[threadId]) return;
  const unreadCompleted = { ...get().unreadCompleted };
  delete unreadCompleted[threadId];
  set({ unreadCompleted });
  saveUnreadCompleted(unreadCompleted);
}

function clearVisibleUnread() {
  if (document.hidden) return;
  for (const threadId of visibleThreads()) if (threadId !== keptUnread) clearUnread(threadId);
}

let summaryVersion = 0;
const summaryUpdatedAt = new Map<string, number>();
const summaryRemovedAt = new Map<string, number>();

function mergeSummaries(threads: ThreadSummary[]) {
  threads = threads.filter((thread) => !isExcludedCodexThread(thread));
  if (threads.length === 0) return;
  noticeTransitions(threads);
  const version = ++summaryVersion;
  const next = { ...get().threads };
  const unreadCompleted = { ...get().unreadCompleted };
  let unreadChanged = false;
  for (const thread of threads) {
    next[thread.id] = thread;
    summaryUpdatedAt.set(thread.id, version);
    summaryRemovedAt.delete(thread.id);
    if (thread.archived && unreadCompleted[thread.id]) {
      delete unreadCompleted[thread.id];
      unreadChanged = true;
    }
  }
  const open = { ...get().open };
  for (const thread of threads) if (open[thread.id]) open[thread.id] = { ...open[thread.id]!, summary: thread };
  set(unreadChanged ? { threads: next, open, unreadCompleted } : { threads: next, open });
  if (unreadChanged) saveUnreadCompleted(unreadCompleted);
}

function applyThreadEvent(threadId: string, event: ThreadEvent) {
  switch (event.type) {
    case "item_added":
    case "item_updated":
      patchOpen(threadId, (thread) => ({ items: upsertItem(thread.items, event.item) }));
      if (event.item.type === "request" && event.item.resolution) forgetQuestionProgress(threadId, event.item.requestId);
      if (event.item.type === "tool_call" && event.item.childThreadIds.length > 0) {
        syncMissingChildren(threadId, [event.item]);
      }
      break;
    case "text_delta":
      patchOpen(threadId, (thread) => ({
        items: thread.items.map((item) =>
          item.id === event.itemId && (item.type === "agent_message" || item.type === "reasoning")
            ? { ...item, text: item.text + event.delta }
            : item,
        ),
      }));
      break;
    case "summary": {
      const previousChildCount = get().open[threadId]?.summary.childCount ?? get().threads[threadId]?.childCount ?? 0;
      mergeSummaries([event.thread]);
      if (event.thread.childCount > previousChildCount) {
        syncMissingChildren(threadId, [], event.thread.childCount, previousChildCount);
      }
      break;
    }
    case "options":
      patchOpen(threadId, () => ({ options: event.options }));
      break;
    case "commands":
      patchOpen(threadId, () => ({ commands: event.commands }));
      break;
    case "usage":
      patchOpen(threadId, () => ({ usage: event.usage }));
      break;
    case "queue":
      patchOpen(threadId, () => ({ queue: event.messages }));
      break;
    case "side_answers":
      patchOpen(threadId, () => ({ sideAnswers: event.answers }));
      break;
  }
}

function handleEvent(event: ServerEvent) {
  switch (event.event) {
    case "thread.event": {
      const { threadId, seq } = event.data;
      const thread = get().open[threadId];
      if (!thread || seq <= thread.seq) return;
      if (seq !== thread.seq + 1) {
        // The core replays what followed its snapshot, so an open under way already covers this
        // event. Another one would discard that answer, again for every event of a streaming reply.
        if (!opening.has(threadId)) void actions.openThread(threadId, true).catch(() => undefined);
        return;
      }
      patchOpen(threadId, () => ({ seq }));
      applyThreadEvent(threadId, event.data.event);
      break;
    }
    case "threads.upserted":
      mergeSummaries(event.data.threads);
      break;
    case "team.updated":
      set({ teams: { ...get().teams, [event.data.team.threadId]: event.data.team } });
      break;
    case "thread.completed":
      noticeCompletion(event.data.thread);
      break;
    case "threads.removed": {
      const version = ++summaryVersion;
      const threads = { ...get().threads };
      const teams = { ...get().teams };
      const unreadCompleted = { ...get().unreadCompleted };
      const sideDrafts = { ...get().sideDrafts };
      const sideQuestions = { ...get().sideQuestions };
      const drafts = { ...get().drafts };
      const outgoing = { ...get().outgoing };
      const draftNotices = { ...get().draftNotices };
      const unconfirmedDrafts = { ...get().unconfirmedDrafts };
      const open = { ...get().open };
      let unreadChanged = false;
      for (const id of event.data.threadIds) {
        delete threads[id];
        delete teams[id];
        delete sideDrafts[id];
        delete sideQuestions[id];
        delete open[id];
        delete drafts[id];
        delete outgoing[id];
        delete draftNotices[id];
        delete unconfirmedDrafts[id];
        sendAttempts.delete(id);
        summaryUpdatedAt.delete(id);
        summaryRemovedAt.set(id, version);
        if (unreadCompleted[id]) {
          delete unreadCompleted[id];
          unreadChanged = true;
        }
      }
      set({ threads, teams, sideDrafts, sideQuestions, drafts, outgoing, draftNotices, unconfirmedDrafts, open, ...(unreadChanged ? { unreadCompleted } : {}) });
      const removed = new Set(event.data.threadIds);
      const key = event.data.threadIds[0];
      if (key) persistDrafts(key, undefined, removed);
      const route = get().route;
      if (route.view === "thread" && removed.has(route.threadId)) actions.navigate({ view: "empty" }, true);
      if (unreadChanged) saveUnreadCompleted(unreadCompleted);
      break;
    }
    case "agents.updated":
      set({ agents: event.data.agents, agentsLoading: false });
      break;
    case "agents.optionsChanged": {
      const id = event.data.agentId;
      set({ optionsRevision: { ...get().optionsRevision, [id]: (get().optionsRevision[id] ?? 0) + 1 } });
      break;
    }
    case "agents.changed": {
      const updated = event.data.agent;
      const current = get().agents;
      const index = current.findIndex((agent) => agent.id === updated.id);
      const agents = index >= 0
        ? current.map((agent, i) => (i === index ? updated : agent))
        : [...current, updated];
      set({ agents });
      break;
    }
    case "projects.updated":
      set({ projects: event.data.projects });
      break;
    case "remote.updated":
      set({ remote: event.data.status });
      break;
    case "storage.updated":
      actions.setStorage(event.data.status);
      break;
    case "app.navigate":
      actions.navigate({ view: "thread", threadId: event.data.threadId });
      break;
    case "voice.progress":
      set({ voiceProgress: event.data });
      if (event.data.done) void actions.refreshVoice();
      break;
    case "update.progress":
      set({
        updateProgress: event.data,
        updateInstalling: !event.data.done,
      });
      if (event.data.error) toast.error(event.data.error);
      break;
    case "terminal.output":
      emitTerminalOutput(event.data.id, event.data.data);
      break;
    case "terminal.exit":
      emitTerminalExit(event.data.id, event.data.code);
      break;
    case "lsp.message":
      emitLspMessage(event.data.id, event.data.message);
      break;
    case "lsp.exit":
      emitLspExit(event.data.id, event.data.code);
      break;
    case "index.progress":
      break;
    case "app.resync":
      void loadLists().catch((error) => toast.error(errorMessage(error)));
      for (const id of Object.keys(get().open)) void actions.openThread(id, true).catch(() => undefined);
      break;
  }
}

let storageWrites = 0;
let storageRead: Promise<void> | null = null;
let storageReadAgain = false;

const FIRST_PAGE = 500;
const PROJECT_PAGE = 200;
let threadsLoadGen = 0;

async function loadThreads() {
  const generation = ++threadsLoadGen;
  const startedVersion = summaryVersion;
  const api = client();
  const listParams = rootListParams();
  const [page, active] = await Promise.all([
    api.request("threads.list", { ...listParams, limit: FIRST_PAGE }),
    api.request("threads.active", {}).catch((error: unknown) => {
      if (error instanceof RpcFailure && error.code === "not_found") return { threads: [] };
      throw error;
    }),
  ]);
  if (generation !== threadsLoadGen) return;

  const extraById = new Map<string, ThreadSummary>();
  let extraScanComplete = !listParams.sources && listParams.includeInternal && page.nextCursor === null;
  const knownIds = new Set<string>([
    ...page.threads.map((thread) => thread.id),
    ...active.threads.map((thread) => thread.id),
  ]);
  const missingUnread = new Set(
    Object.entries(get().unreadCompleted)
      .filter(([id, flag]) => flag && !knownIds.has(id) && (summaryUpdatedAt.get(id) ?? 0) <= startedVersion)
      .map(([id]) => id),
  );
  if (missingUnread.size > 0 && !extraScanComplete) {
    let cursor: string | undefined;
    for (let pages = 0; pages < 4 && missingUnread.size > 0; pages++) {
      const scan = await api
        .request("threads.list", {
          includeArchived: true,
          includeChildren: false,
          includeInternal: true,
          limit: FIRST_PAGE,
          ...(cursor ? { cursor } : {}),
        })
        .catch(() => null);
      if (generation !== threadsLoadGen) return;
      if (!scan) break;
      for (const thread of scan.threads) {
        if (missingUnread.delete(thread.id)) extraById.set(thread.id, thread);
      }
      if (!scan.nextCursor) {
        extraScanComplete = true;
        break;
      }
      cursor = scan.nextCursor;
    }
  }

  const latest = get().threads;
  const open = get().open;
  const removedDuringLoad = (id: string) => (summaryRemovedAt.get(id) ?? 0) > startedVersion;
  const keepNewer = (thread: ThreadSummary) =>
    (summaryUpdatedAt.get(thread.id) ?? 0) > startedVersion && latest[thread.id] ? latest[thread.id]! : thread;

  const map: Record<string, ThreadSummary> = {};
  for (const thread of Object.values(latest)) if (thread.parent && open[thread.parent.threadId]) map[thread.id] = thread;
  const inProgress = (thread: ThreadSummary) => !thread.parent && (needsThreadAttention(thread) || thread.live);
  for (const thread of Object.values(latest)) if (inProgress(thread)) map[thread.id] = thread;
  for (const { summary } of Object.values(open)) if (inProgress(summary) && !removedDuringLoad(summary.id)) map[summary.id] ??= keepNewer(summary);
  for (const thread of page.threads) if (!isExcludedCodexThread(thread) && !removedDuringLoad(thread.id)) map[thread.id] = keepNewer(thread);
  for (const thread of active.threads) if (!isExcludedCodexThread(thread) && !removedDuringLoad(thread.id)) map[thread.id] ??= keepNewer(thread);
  for (const [id, ver] of summaryUpdatedAt) {
    if (ver > startedVersion && latest[id] && !removedDuringLoad(id)) map[id] = latest[id]!;
  }

  const unreadCompleted = { ...get().unreadCompleted };
  let unreadChanged = false;
  for (const [id, flag] of Object.entries(unreadCompleted)) {
    if (!flag) continue;
    const verified = map[id] ?? (extraById.has(id) ? keepNewer(extraById.get(id)!) : undefined);
    if (verified) {
      if (verified.archived || verified.parent || isExcludedCodexThread(verified)) {
        delete unreadCompleted[id];
        unreadChanged = true;
      } else {
        map[id] ??= verified;
      }
    } else if (extraScanComplete || removedDuringLoad(id)) {
      delete unreadCompleted[id];
      unreadChanged = true;
    } else if (latest[id] && !latest[id]!.archived) {
      map[id] ??= latest[id]!;
    }
  }
  set({
    threads: map,
    threadsLoaded: true,
    threadsCursor: page.nextCursor,
    projectCursors: {},
    ...(unreadChanged ? { unreadCompleted } : {}),
  });
  if (unreadChanged) saveUnreadCompleted(unreadCompleted);
}

let agentsInflight: Promise<AgentInfo[]> | null = null;

function fetchAgents(refresh: boolean): Promise<AgentInfo[]> {
  if (!refresh && agentsInflight) return agentsInflight;
  set({ agentsLoading: true });
  const promise = client()
    .request(refresh ? "agents.refresh" : "agents.list", {})
    .then(({ agents }) => {
      set({ agents, agentsLoading: false });
      return agents;
    })
    .finally(() => {
      if (agentsInflight === promise) agentsInflight = null;
      set({ agentsLoading: false });
    });
  if (!refresh) agentsInflight = promise;
  return promise;
}

async function loadTeams() {
  const { teams } = await client()
    .request("teams.list", {})
    .catch((error: unknown) => {
      // Older hosts have no multi-agent sessions.
      if (error instanceof RpcFailure && error.code === "not_found") return { teams: [] };
      throw error;
    });
  set({ teams: Object.fromEntries(teams.map((team) => [team.threadId, team])) });
}

async function loadLists(reloadPrefs = false) {
  const api = client();
  void fetchAgents(false).catch((error) => toast.error(errorMessage(error)));
  const meta = Promise.all([
    api.request("projects.list", {}),
    api.request("settings.get", {}).catch(() => null),
    api.request("voice.status", {}).catch(() => null),
  ]).then(([projects, settings, voice]) => {
    set({ projects: projects.projects, ...(settings ? { settings } : {}), ...(voice ? { voice } : {}) });
  });
  meta.catch(() => undefined);
  if (prefsLoaded && !reloadPrefs) {
    flushPrefs();
  } else {
    if (prefsLoaded) flushPrefs();
    prefsLoading ??= loadPrefs().finally(() => { prefsLoading = undefined; });
    await prefsLoading;
  }
  if (get().connection !== "open") return false;
  await Promise.all([meta, loadThreads(), loadTeams()]);
  return true;
}

export function isCatalogStub(thread: Pick<ThreadSummary, "origin">) {
  return !!thread.origin?.startsWith("Codex desktop catalog (");
}

export function isActiveRootThread(
  thread: ThreadSummary,
  filters: Pick<Filters, "showArchived" | "showInternal">,
  unreadCompleted: Record<string, boolean> = get().unreadCompleted,
) {
  return (
    !thread.parent &&
    (needsThreadAttention(thread) || !!unreadCompleted[thread.id]) &&
    !isCatalogStub(thread) &&
    (isBusy(thread) || filters.showArchived || !thread.archived) &&
    (thread.live || !thread.internal || filters.showInternal)
  );
}

export function compareActive(a: ThreadSummary, b: ThreadSummary) {
  return activeOrder(a) - activeOrder(b) || b.updatedAt - a.updatedAt;
}

export function isExcludedCodexThread(thread: Pick<ThreadSummary, "agentId" | "origin" | "source">) {
  return thread.agentId === "codex" && (
    thread.source === "cloud" ||
    thread.origin === "chatgpt" ||
    thread.origin === "Codex desktop catalog (cloud)" ||
    thread.origin === "Codex desktop catalog (remote)"
  );
}

/** Sidebar lists hold root threads only, so child sessions never eat into a page. */
function rootListParams() {
  const { showInternal, sources } = get().filters;
  return {
    includeArchived: true,
    includeChildren: false,
    includeInternal: showInternal,
    ...(sources.length > 0 ? { sources } : {}),
  };
}

const childrenInflight = new Map<string, Promise<ThreadSummary[]>>();
const childrenReload = new Set<string>();
const missingChildrenFetched = new Map<string, Set<string>>();

function loadChildren(threadId: string): Promise<ThreadSummary[]> {
  const existing = childrenInflight.get(threadId);
  if (existing) {
    childrenReload.add(threadId);
    return existing;
  }
  const run = async (): Promise<ThreadSummary[]> => {
    let latest: ThreadSummary[] = [];
    for (;;) {
      childrenReload.delete(threadId);
      const page = await client().request("threads.list", {
        parentId: threadId,
        includeChildren: true,
        includeInternal: true,
        includeArchived: true,
        limit: 100,
      });
      latest = page.threads.filter((thread) => !isExcludedCodexThread(thread));
      mergeSummaries(latest);
      if (!childrenReload.has(threadId)) return latest;
    }
  };
  const promise = run().finally(() => {
    childrenReload.delete(threadId);
    if (childrenInflight.get(threadId) === promise) childrenInflight.delete(threadId);
  });
  childrenInflight.set(threadId, promise);
  return promise;
}

function syncMissingChildren(
  parentId: string,
  items: readonly Item[],
  childCount?: number,
  previousChildCount?: number,
) {
  const threads = get().threads;
  const attempted = missingChildrenFetched.get(parentId);
  const missing: string[] = [];
  for (const item of items) {
    if (item.type !== "tool_call") continue;
    for (const childId of item.childThreadIds) {
      if (!threads[childId] && !attempted?.has(childId)) missing.push(childId);
    }
  }
  const countGrew =
    childCount !== undefined &&
    childCount > (previousChildCount ?? 0) &&
    Object.values(threads).filter((thread) => thread.parent?.threadId === parentId).length < childCount;
  if (missing.length === 0 && !countGrew) return;
  if (missing.length > 0) {
    const tracked = attempted ?? new Set<string>();
    for (const id of missing) tracked.add(id);
    missingChildrenFetched.set(parentId, tracked);
  }
  void loadChildren(parentId)
    .then(() => {
      const current = get().threads;
      const tracked = missingChildrenFetched.get(parentId);
      if (!tracked) return;
      for (const id of missing) if (current[id]) tracked.delete(id);
      if (tracked.size === 0) missingChildrenFetched.delete(parentId);
    })
    .catch(() => {
      const tracked = missingChildrenFetched.get(parentId);
      if (!tracked) return;
      for (const id of missing) tracked.delete(id);
      if (tracked.size === 0) missingChildrenFetched.delete(parentId);
    });
}

let prefsLoaded = false;
let prefsLoading: Promise<void> | undefined;

async function loadPrefs() {
  const api = client();
  const remote = await api
    .request("prefs.get", {})
    .then(({ prefs }) => (prefs && typeof prefs === "object" && !Array.isArray(prefs) ? (prefs as PrefsData) : null))
    .catch(() => undefined);
  if (remote === undefined) return;
  const prefs = connectPrefs(remote, (prefs) => api.request("prefs.set", { prefs: prefs as never }));
  set({
    projectExpanded: prefs.projectExpanded ?? get().projectExpanded,
    filters: sanitizeFilters(prefs.filters),
    unreadCompleted: { ...getStoredUnreadCompleted(), ...get().unreadCompleted },
  });
  prefsLoaded = true;
  clearVisibleUnread();
}

let initialListsDone = false;
let initialListsWaiters: (() => void)[] = [];

function markInitialListsSettled() {
  if (initialListsDone) return;
  initialListsDone = true;
  const waiters = initialListsWaiters;
  initialListsWaiters = [];
  for (const resolve of waiters) resolve();
}

function waitForInitialLists(): Promise<void> {
  if (initialListsDone || get().threadsLoaded) return Promise.resolve();
  return new Promise((resolve) => {
    initialListsWaiters.push(resolve);
  });
}

async function syncLists(reloadPrefs = false): Promise<boolean> {
  if (get().connection !== "open") return false;
  return loadLists(reloadPrefs);
}

let started = false;
let updateCheckTimer: ReturnType<typeof setTimeout> | null = null;
let updateCheckDone = false;
let badgeClearedOnFocus = false;
let lastBadgeKey: string | null = null;
let indexErrorShown = false;

function syncBadge() {
  const { app, threads, unreadCompleted, settings, connection } = get();
  if (!app) return;
  const notif = resolvedNotificationSettings(settings);
  const effectiveUnread = notif.badgeClear === "on_window_focus" && badgeClearedOnFocus ? {} : unreadCompleted;
  const { count, tone } = computeBadgeState(threads, effectiveUnread, notif);
  const key = `${count}:${tone}`;
  if (lastBadgeKey === key) return;
  lastBadgeKey = key;
  if (!app.remoteClient && connection === "open") {
    void client().request("app.setBadge", { count, tone }).catch(() => undefined);
  } else {
    setBrowserBadge(count, tone);
  }
}

export function startSync() {
  if (started) return;
  started = true;
  useStore.subscribe(syncBadge);
  useStore.subscribe((state, previous) => {
    if (state.route !== previous.route) rememberRoute(state.route);
    if (state.route !== previous.route || state.terminalTabs !== previous.terminalTabs || state.editorTabs !== previous.editorTabs || state.threadsLoaded !== previous.threadsLoaded) syncSplit();
    if (state.drafts !== previous.drafts || state.outgoing !== previous.outgoing) releaseAttachments(previous, state);
  });
  usePrefs.subscribe((state, previous) => {
    if (state.tabGroups !== previous.tabGroups) syncSplit();
  });
  if (get().route.view === "thread") rememberRoute(get().route);
  const unlock = () => unlockNotificationAudio();
  window.addEventListener("pointerdown", unlock, { once: true, passive: true });
  window.addEventListener("keydown", unlock, { once: true, passive: true });
  const api = client();
  api.onEvent(handleEvent);
  api.onStatus((status, { info, reconnected }) => {
    const drafts = info && !get().app ? restoreDrafts(info.remoteClient) : undefined;
    set({ connection: status, ...(info ? { app: info } : {}), ...(drafts ? { drafts } : {}) });
    if (status === "closed") {
      authApi()
        .session()
        .then((session) => {
          if (session !== null) return;
          if (get().app?.remoteClient) {
            draftStorageKey = null;
            draftStorageLocal = false;
            sendAttempts.clear();
            set({ authLost: true, drafts: {}, outgoing: {}, unconfirmedDrafts: {}, draftNotices: {}, sideDrafts: {} });
          } else {
            set({ authLost: true });
          }
        })
        .catch(() => undefined);
    }
    if (status !== "open") return;
    reportPresence();
    if (info?.remoteClient) void syncPush(resolvedLanguage(usePrefs.getState().language)).catch(() => undefined);
    lastBadgeKey = null;
    syncBadge();
    void syncLists(reconnected)
      .then((completed) => {
        if (completed) markInitialListsSettled();
      })
      .catch((error) => {
        if (!(error instanceof RpcFailure && error.code === "disconnected")) {
          markInitialListsSettled();
        }
        toast.error(errorMessage(error));
      });
    if (info?.indexError && !indexErrorShown) {
      indexErrorShown = true;
      toast.error(translate(resolvedLanguage(usePrefs.getState().language), "storage.indexUnavailable"));
    }
    if (info && !info.remoteClient && !updateCheckDone && !updateCheckTimer) {
      updateCheckTimer = setTimeout(() => {
        updateCheckTimer = null;
        if (get().connection !== "open" || get().app?.remoteClient) return;
        void actions.checkUpdate(true).then((result) => {
          if (!result) return;
          updateCheckDone = true;
          if (result.available && result.latestVersion) {
            const lang = resolvedLanguage(usePrefs.getState().language);
            toast.info(translate(lang, "update.availableToast", { version: `v${result.latestVersion}` }));
          }
        });
      }, 4500);
    }
    if (!reconnected) return;
    void actions.refreshStorage().catch(() => undefined);
    for (const id of Object.keys(get().open)) void actions.openThread(id, true).catch(() => undefined);
  });
  api.start();
  window.addEventListener("popstate", (event) => {
    const idx = typeof event.state?.luneeNav === "number" ? event.state.luneeNav : null;
    if (idx !== null && idx >= 0) {
      navIndex = idx;
      if (idx > navMax) setNavMax(idx);
    } else {
      navIndex = 0;
      setNavMax(0);
    }
    const route = routeFromLocation();
    set(routePatch(route));
    if (route.view === "thread") clearUnread(route.threadId);
  });
  const seen = () => {
    if (document.hidden) return;
    const notif = resolvedNotificationSettings(get().settings);
    if (notif.badgeClear === "on_window_focus") {
      if (!badgeClearedOnFocus) {
        badgeClearedOnFocus = true;
        syncBadge();
      }
    }
    clearVisibleUnread();
  };
  document.addEventListener("visibilitychange", seen);
  document.addEventListener("visibilitychange", reportPresence);
  let hidden = getDesktopChrome().hidden;
  subscribeDesktopChrome(() => {
    if (getDesktopChrome().hidden === hidden) return;
    hidden = getDesktopChrome().hidden;
    reportPresence();
  });
  window.addEventListener("focus", seen);
  navigator.serviceWorker?.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as { type?: unknown; threadId?: unknown } | null;
    if (data?.type === "lunee:open-thread" && typeof data.threadId === "string") {
      actions.navigate({ view: "thread", threadId: data.threadId });
    }
  });
  let language = usePrefs.getState().language;
  usePrefs.subscribe((state) => {
    if (state.language === language) return;
    language = state.language;
    if (get().app?.remoteClient && get().connection === "open") {
      void syncPush(resolvedLanguage(language)).catch(() => undefined);
    }
  });
}

/** Tells the core whether this page is on screen; background refreshes wait for one that is. */
function reportPresence() {
  if (get().connection !== "open") return;
  void client()
    .request("app.presence", { visible: document.visibilityState === "visible" && !getDesktopChrome().hidden })
    .catch(() => undefined);
}

/** What else changes when the route does: child drawers and find belong to the thread they were opened on. */
function routePatch(route: Route): Partial<State> {
  const find = get().find;
  if (route.view !== "thread" || route.threadId !== keptUnread) keptUnread = null;
  return {
    route,
    mobileSidebarOpen: false,
    ...(leavesChildDrawer(get().route, route) ? { rightDrawer: null } : {}),
    ...(find && (route.view !== "thread" || route.threadId !== find.threadId) ? { find: null } : {}),
  };
}

function leavesChildDrawer(from: Route, to: Route) {
  const kind = get().rightDrawer?.kind;
  if (kind !== "child" && kind !== "children" && kind !== "side") return false;
  return from.view !== to.view || (from.view === "thread" && to.view === "thread" && from.threadId !== to.threadId);
}

const gitInflight = new Map<string, Promise<GitStatusResult | null>>();
const worktreeInflight = new Map<string, Promise<WorktreesResult | null>>();

function applySnapshot(threadId: string, result: ThreadOpenResult) {
  generations.set(threadId, (generations.get(threadId) ?? 0) + 1);
  const previous = get().open[threadId];
  set({
    open: {
      ...get().open,
      [threadId]: {
        summary: result.thread,
        items: sortItems(result.items),
        hasMore: result.hasMore,
        seq: result.seq,
        options: result.options,
        commands: result.commands,
        usage: result.usage,
        queue: result.queue ?? [],
        sideAnswers: result.sideAnswers ?? previous?.sideAnswers ?? [],
        scrollSignal: (previous?.scrollSignal ?? 0) + 1,
        loadingOlder: false,
      },
    },
    threads: { ...get().threads, [threadId]: result.thread },
  });
  missingChildrenFetched.delete(threadId);
  if (result.thread.childCount > 0) {
    void loadChildren(threadId).catch(() => undefined);
  } else {
    syncMissingChildren(threadId, result.items);
  }
}

function threadCwd(threadId: string) {
  return get().open[threadId]?.summary.cwd ?? get().threads[threadId]?.cwd ?? null;
}

/** Root threads in sidebar order — the Active list (same rule as the sidebar) first, then newest
 * restricted to what the sidebar would list. Backs Alt+Arrow cycling and Alt+1..9 jumps. */
function sidebarOrder() {
  const { threads, filters, projects, settings } = get();
  const prefs = usePrefs.getState();
  const hidden = hiddenProjectKeys(projects);
  const disabled = (agentId: string) =>
    prefs.hideDisabledAgentHistory && agentId !== TEAM_AGENT_ID && settings?.agents[agentId]?.enabled !== true && !filters.agentIds.includes(agentId);
  const listed = Object.values(threads)
    .filter(
      (thread) =>
        !thread.parent &&
        !needsThreadAttention(thread) &&
        !get().unreadCompleted[thread.id] &&
        (prefs.sidebarScope === "all" || thread.source === "lunee") &&
        (filters.showArchived || !thread.archived) &&
        (filters.agentIds.length === 0 || filters.agentIds.includes(thread.agentId)) &&
        (filters.sources.length === 0 || filters.sources.includes(thread.source)) &&
        (!thread.internal || filters.showInternal || filters.sources.includes("exec")) &&
        (!isCatalogStub(thread) || filters.showInternal) &&
        (filters.showHidden || !hidden.has(normalizePathKey(thread.cwd))) &&
        !disabled(thread.agentId),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return [...activeThreads(), ...listed];
}

function activeThreads() {
  const { threads, filters } = get();
  return Object.values(threads)
    .filter((thread) => isActiveRootThread(thread, filters))
    .sort(compareActive);
}

const opening = new Map<string, Promise<void>>();
const refs = new Map<string, number>();
const sendAttempts = new Map<string, SendAttempt>();
/** Attempts the core confirmed it did not hand to the agent. */
const takenBack = new Set<string>();
/** How long a delivered message waits for the thread to show it. */
const DELIVERED_MS = 5_000;
let draftStorageKey: string | null = null;
let draftStorageLocal = false;

const LOCAL_DRAFTS_KEY = "lunee:drafts";

function setDraftNotice(key: string, notice: DraftNotice | null) {
  const current = get().draftNotices;
  if ((current[key] ?? null) === notice) return;
  const draftNotices = { ...current };
  if (notice) draftNotices[key] = notice;
  else delete draftNotices[key];
  set({ draftNotices });
}

function pendingDraftKey(key: string, pending: StoredDraft["pending"]) {
  if (key !== "new" || !pending) return key;
  try {
    const target = JSON.parse(pending.target);
    return Array.isArray(target) && typeof target[1] === "string" ? newDraftKey(target[1]) : key;
  } catch {
    return key;
  }
}

function applyStoredDraft(drafts: Map<string, Draft>, key: string, stored: StoredDraft) {
  drafts.set(key, {
    text: stored.text,
    mentioned: stored.mentioned,
    files: stored.files ?? [],
    attachments: (stored.attachments ?? []).map((attachment) => ({ ...attachment, id: nextAttachmentId(), url: "" })),
  });
  if (stored.images) setDraftNotice(key, "imagesLost");
  if (typeof stored.pending?.id === "string" && typeof stored.pending.target === "string") {
    sendAttempts.set(key, { ...stored.pending, restored: true });
  }
}

function restoreDrafts(remote: boolean) {
  draftStorageLocal = !remote;
  draftStorageKey = remote ? pairedDraftStorageKey(getSession()) : null;
  if (!remote) return restoreLocalDrafts();
  if (!draftStorageKey) return undefined;
  const drafts = new Map(Object.entries(get().drafts));
  try {
    const stored = JSON.parse(sessionStorage.getItem(draftStorageKey) ?? "{}") as Record<string, StoredDraft>;
    for (const [storedKey, entry] of Object.entries(stored)) {
      const draft = readStoredDraft(entry);
      const key = pendingDraftKey(storedKey, draft?.pending);
      if (draft && !drafts.has(key)) applyStoredDraft(drafts, key, draft);
    }
  } catch {
    return undefined;
  }
  return Object.fromEntries(drafts);
}

function restoreLocalDrafts() {
  const drafts = new Map(Object.entries(get().drafts));
  try {
    const stored = recovery?.drafts ?? JSON.parse(localStorage.getItem(LOCAL_DRAFTS_KEY) ?? "{}") as Record<string, StoredDraft>;
    let totalBytes = 2;
    let count = 0;
    for (const [storedKey, entry] of Object.entries(stored)) {
      if (count >= MAX_LOCAL_DRAFTS) break;
      const draft = readStoredDraft(entry);
      const key = pendingDraftKey(storedKey, draft?.pending);
      if (!draft || drafts.has(key)) continue;
      const entryBytes = storedEntryBytes(key, draft);
      if (entryBytes > MAX_LOCAL_DRAFT_BYTES || totalBytes + entryBytes > MAX_LOCAL_DRAFTS_TOTAL_BYTES) continue;
      totalBytes += entryBytes;
      count += 1;
      applyStoredDraft(drafts, key, draft);
    }
  } catch {
    return undefined;
  }
  return Object.fromEntries(drafts);
}

/** What a restart brings back: a message on its way counts as a draft until it is delivered. */
function storedDraft(key: string): StoredDraft | null {
  const typed = get().drafts[key];
  const sent = get().outgoing[key];
  if (!sent || sent.stage === "delivered") return storeDraft(typed, sendAttempts.get(key));
  return typed ? storeDraft(joinDrafts(sent.draft, typed)) : storeDraft(sent.draft, sendAttempts.get(key));
}

export function isSending(state: State, key: string) {
  const outgoing = state.outgoing[key];
  return !!outgoing && outgoing.stage !== "delivered";
}

/** The message to show at the end of a thread until the thread itself has it. */
export function shownOutgoing(state: State, key: string) {
  const outgoing = state.outgoing[key];
  if (!outgoing || outgoing.after === null) return null;
  return lastUserOrdinal(state.open[key]) > outgoing.after ? null : outgoing;
}

function lastUserOrdinal(thread: OpenThread | undefined) {
  return thread?.items.findLast((item) => item.type === "user_message")?.ordinal ?? -1;
}

function patchOutgoing(key: string, id: string, patch: Partial<Outgoing> | null) {
  const { [key]: current, ...rest } = get().outgoing;
  if (current?.id !== id) return;
  set({ outgoing: patch ? { ...rest, [key]: { ...current, ...patch } } : rest });
}

/** Puts a message that did not go out back into the composer, above what was typed since. */
function returnOutgoing(key: string, id: string) {
  const { [key]: current, ...outgoing } = get().outgoing;
  if (current?.id !== id) return;
  const typed = get().drafts[key];
  const joined = typed ? joinDrafts(current.draft, typed) : current.draft;
  const draft: Draft = { ...joined, files: joined.files ?? [] };
  const drafts = { ...get().drafts };
  if (draft.text || draft.attachments.length || draft.files.length) drafts[key] = draft;
  if (typed) sendAttempts.delete(key);
  set({ outgoing, drafts });
  persistDrafts(key);
}

const heldAttachments = (state: State) =>
  [...Object.values(state.drafts), ...Object.values(state.outgoing).map(({ draft }) => draft)].flatMap((draft) => draft.attachments);

/** Forgets the images no draft holds any more: sent, removed, or gone with their draft. */
function releaseAttachments(before: State, after: State) {
  const held = heldAttachments(after);
  const dropped = heldAttachments(before).filter((attachment) => !held.includes(attachment));
  for (const { id, ref, url } of dropped) {
    if (held.some((attachment) => attachment.id === id || (ref && attachment.ref === ref))) continue;
    if (url) URL.revokeObjectURL(url);
    if (ref) void removeAttachment(ref).catch(() => undefined);
  }
}

const holds = (draft: Draft, id: number) => draft.attachments.some((attachment) => attachment.id === id);

/** Changes the images of the draft or outgoing message that has this one. */
function editAttachments(id: number, edit: (attachments: DraftAttachment[]) => DraftAttachment[]) {
  const { drafts, outgoing } = get();
  const key = Object.keys(drafts).find((entry) => holds(drafts[entry]!, id));
  if (key) {
    const draft = drafts[key]!;
    set({ drafts: { ...drafts, [key]: { ...draft, attachments: edit(draft.attachments) } } });
    persistDrafts(key);
    return true;
  }
  const sentKey = Object.keys(outgoing).find((entry) => holds(outgoing[entry]!.draft, id));
  if (!sentKey) return false;
  const { id: outgoingId, draft } = outgoing[sentKey]!;
  patchOutgoing(sentKey, outgoingId, { draft: { ...draft, attachments: edit(draft.attachments) } });
  persistDrafts(sentKey);
  return true;
}

/** Fills in what the core reported about an image. The message it belongs to stays the same. */
function patchAttachment(id: number, patch: Partial<DraftAttachment>) {
  return editAttachments(id, (attachments) =>
    attachments.map((attachment) => (attachment.id === id ? { ...attachment, ...patch } : attachment)),
  );
}

function dropAttachment(id: number) {
  const without = (attachments: DraftAttachment[]) => attachments.filter((attachment) => attachment.id !== id);
  const key = Object.keys(get().drafts).find((entry) => holds(get().drafts[entry]!, id));
  if (key) actions.updateDraft(key, (draft) => ({ ...draft, attachments: without(draft.attachments) }));
  else editAttachments(id, without);
  return key;
}

/** Whether two drafts hold the same message, whatever its images' uploads have reached. */
function sameDraft(a = emptyDraft, b = emptyDraft) {
  const images = (draft: Draft) => draft.attachments.map(({ id }) => id).join();
  return a.text === b.text && a.mentioned === b.mentioned && a.files === b.files && images(a) === images(b);
}

const uploads = new Map<number, Promise<string>>();
const previews = new Set<number>();

function persistDrafts(changedKey: string, movedFrom?: string, removed?: ReadonlySet<string>) {
  if (draftStorageKey) {
    const stored = [...new Set([...Object.keys(get().drafts), ...Object.keys(get().outgoing)])].flatMap((key) => {
      const draft = storedDraft(key);
      return draft ? [[key, draft]] : [];
    });
    try {
      if (stored.length) sessionStorage.setItem(draftStorageKey, JSON.stringify(Object.fromEntries(stored)));
      else sessionStorage.removeItem(draftStorageKey);
      keptDraftNotice(changedKey, true);
    } catch {
      keptDraftNotice(changedKey, false);
      try {
        sessionStorage.removeItem(draftStorageKey);
      } catch {
        return;
      }
    }
    return;
  }
  if (!draftStorageLocal) return;
  const merged = new Map<string, StoredDraft>();
  try {
    const existing = recovery?.drafts ?? JSON.parse(localStorage.getItem(LOCAL_DRAFTS_KEY) ?? "{}") as Record<string, StoredDraft>;
    for (const [key, entry] of Object.entries(existing)) {
      const kept = removed?.has(key) ? null : readStoredDraft(entry);
      if (kept) merged.set(key, kept);
    }
  } catch {
    // Ignore malformed prior storage.
  }
  const draft = storedDraft(changedKey);
  if (movedFrom && merged.get(movedFrom)?.text === draft?.text) merged.delete(movedFrom);
  merged.delete(changedKey);
  if (draft) merged.set(changedKey, draft);
  const kept = keepRecentDrafts([...merged.entries()]);
  const fits = !draft || kept.some(([key]) => key === changedKey);
  if (recovery) {
    recovery.drafts = Object.fromEntries(kept);
    keptDraftNotice(changedKey, fits);
    saveRecovery(!draft || sendAttempts.has(changedKey));
    return;
  }
  try {
    if (kept.length) localStorage.setItem(LOCAL_DRAFTS_KEY, JSON.stringify(Object.fromEntries(kept)));
    else localStorage.removeItem(LOCAL_DRAFTS_KEY);
    keptDraftNotice(changedKey, fits);
  } catch {
    keptDraftNotice(changedKey, false);
  }
}

/** Warns when the draft being typed will not survive a restart, and clears the warning once it will. */
function keptDraftNotice(key: string, kept: boolean) {
  if (!storedDraft(key)) {
    setDraftNotice(key, null);
    return;
  }
  if (!kept) setDraftNotice(key, "notKept");
  else if (get().draftNotices[key] === "notKept") setDraftNotice(key, null);
}

async function submitDraft<T>(
  key: string,
  target: string,
  request: (receipt: { clientMessageId: string; recoverOnly?: boolean }) => Promise<T>,
): Promise<T> {
  const previous = sendAttempts.get(key);
  const recoverOnly = previous && (previous.restored || previous.target === target);
  const attempt = recoverOnly ? previous : { id: randomId(), target };
  sendAttempts.set(key, attempt);
  persistDrafts(key);
  let uncertain = false;
  let deliveryUnknown = false;
  let recovering = !!recoverOnly;
  // A lost connection leaves open whether the message arrived. Asking for its receipt waits in
  // the transport until the connection is back.
  const deliver = async (): Promise<T> => {
    try {
      return await request({ clientMessageId: attempt.id, ...(recovering ? { recoverOnly: true } : {}) });
    } catch (error) {
      if (takenBack.has(attempt.id)) throw new RpcFailure("cancelled", "The message was not sent");
      if (!(error instanceof RpcFailure && error.code === "disconnected")) throw error;
      recovering = true;
      return deliver();
    }
  };
  try {
    if (recovery) await saving;
    const result = await deliver();
    if (get().unconfirmedDrafts[key]) {
      const unconfirmedDrafts = { ...get().unconfirmedDrafts };
      delete unconfirmedDrafts[key];
      set({ unconfirmedDrafts });
    }
    return result;
  } catch (error) {
    if (error instanceof RpcFailure) {
      uncertain = error.code === "delivery_unknown";
      if (error.code === "delivery_unknown") {
        deliveryUnknown = true;
        set({ unconfirmedDrafts: { ...get().unconfirmedDrafts, [key]: true } });
        const lang = resolvedLanguage(usePrefs.getState().language);
        throw new RpcFailure(error.code, translate(lang, "composer.deliveryUnknown"));
      }
    }
    throw error;
  } finally {
    if (!deliveryUnknown && get().unconfirmedDrafts[key] && !uncertain) {
      const unconfirmedDrafts = { ...get().unconfirmedDrafts };
      delete unconfirmedDrafts[key];
      set({ unconfirmedDrafts });
    }
    takenBack.delete(attempt.id);
    if (!uncertain && sendAttempts.get(key) === attempt) {
      sendAttempts.delete(key);
      persistDrafts(key);
    }
  }
}

/** Shows a thread that was started from the new-thread page with the draft `key`. */
function showStarted(thread: ThreadSummary, key: string, tabRoot: string | null | undefined, navigateOnStart: boolean) {
  if (tabRoot && navigateOnStart) {
    set({ splitLayouts: renameSplitTab(DRAFT_TAB, `thread:${thread.id}`, findGroupRoot(getTabGroups(), tabRoot)) });
    addTabToGroup(tabRoot, thread.id);
  }
  mergeSummaries([thread]);
  const sent = get().outgoing[key];
  if (sent) {
    set({ outgoing: { ...get().outgoing, [thread.id]: { ...sent, stage: "delivered", after: -1 } } });
    setTimeout(() => patchOutgoing(thread.id, sent.id, null), DELIVERED_MS);
  }
  const route = get().route;
  if (navigateOnStart && route.view === "new" && newDraftKey(route.projectPath) === key && (route.tabRoot ?? null) === (tabRoot ?? null)) {
    actions.navigate({ view: "thread", threadId: thread.id });
  } else if (navigateOnStart && !refs.has(thread.id) && !opening.has(thread.id) && !get().open[thread.id]) {
    void client().request("threads.close", { threadId: thread.id }).catch(() => undefined);
  }
}

/** Puts `thread` where the thread it continues was. */
function showInPlaceOf(fromThreadId: string, thread: ThreadSummary) {
  set({ splitLayouts: renameSplitTab(`thread:${fromThreadId}`, `thread:${thread.id}`) });
  replaceTabInGroups(fromThreadId, thread.id);
  mergeSummaries([thread]);
  const route = get().route;
  if (route.view === "thread" && route.threadId === fromThreadId) {
    actions.navigate({ view: "thread", threadId: thread.id }, true);
  } else if (!refs.has(thread.id) && !opening.has(thread.id) && !get().open[thread.id]) {
    void client().request("threads.close", { threadId: thread.id }).catch(() => undefined);
  }
}

/** Each threads.open gets a generation; a late answer to an older request is dropped. */
const generations = new Map<string, number>();
/** Views left while the thread was still loading; close its subscription once the open lands. */
const closeAfterOpen = new Set<string>();

/** Browser history is the single source of truth; these bounds keep Back/Forward inside Lunee. */
const NAV_MAX_KEY = "lunee:nav-max";
let navIndex = typeof history.state?.luneeNav === "number" && history.state.luneeNav >= 0 ? history.state.luneeNav : 0;
let navMax = (() => {
  try {
    const saved = Number(sessionStorage.getItem(NAV_MAX_KEY));
    if (Number.isInteger(saved) && saved >= navIndex) return saved;
  } catch {
    // Ignore storage errors.
  }
  return navIndex;
})();
function setNavMax(next: number) {
  navMax = next;
  try {
    sessionStorage.setItem(NAV_MAX_KEY, String(next));
  } catch {
    // Ignore storage errors.
  }
}
if (typeof history.state?.luneeNav !== "number") {
  history.replaceState({ ...(history.state ?? {}), luneeNav: navIndex }, "", `${location.pathname}${location.search}${location.hash}`);
  setNavMax(navIndex);
}

const takingBack = new Map<string, Promise<ContentBlock[]>>();

/** Removes a queued message from the core and returns its content, or nothing once the agent has it. */
function takeQueued(threadId: string, queueId: string): Promise<ContentBlock[]> {
  const key = `${threadId}\n${queueId}`;
  const inflight = takingBack.get(key);
  if (inflight) return inflight.then(() => []);
  const taken = client()
    .request("threads.cancelQueued", { threadId, queueId })
    .then(({ cancelled }) => cancelled?.content ?? [])
    .finally(() => takingBack.delete(key));
  takingBack.set(key, taken);
  return taken;
}

function applyNavigatedRoute(route: Route) {
  set(routePatch(route));
  if (route.view === "thread") clearUnread(route.threadId);
}

/** Only one prompt shows at a time, so a newer one answers the one it replaces with no. */
function showDetachPrompt(prompt: NonNullable<State["detachPrompt"]>) {
  const replaced = useStore.getState().detachPrompt;
  useStore.setState({ detachPrompt: prompt });
  replaced?.answer?.(false);
}

export const actions = {
  navigate(route: Route, replace = false) {
    const url = routeToUrl(route);
    const currentUrl = `${location.pathname}${location.search}`;
    if (replace) {
      history.replaceState({ luneeNav: navIndex }, "", url);
    } else if (url !== currentUrl) {
      navIndex += 1;
      setNavMax(navIndex);
      history.pushState({ luneeNav: navIndex }, "", url);
    }
    applyNavigatedRoute(route);
  },

  focusPane(paneId: string) {
    const split = currentSplit();
    if (split && listPanes(split.layout.root).some((pane) => pane.id === paneId)) showSplit(split.tabRoot, { ...split.layout, focused: paneId });
  },

  /** Splits the focused pane and opens a new conversation in the new half. */
  splitFocused(side: SplitSide) {
    const split = currentSplit();
    if (!split) return;
    const { tabRoot, layout } = split;
    const { cwd } = get().threads[tabRoot] ?? {};
    const quickChat = isQuickChatFolder(cwd ?? null, get().projects, get().app);
    const draft = layout.draft ?? { projectPath: quickChat ? null : (cwd ?? null), agentId: null };
    actions.splitTab(layout.focused, side, DRAFT_TAB, draft);
  },

  splitTab(paneId: string, side: SplitSide, key: TabKey, draft?: SplitLayout["draft"]) {
    const split = currentSplit();
    if (!split) return;
    if (!paneFits(paneId, side)) {
      toast.info(translate(resolvedLanguage(usePrefs.getState().language), "split.tooSmall"));
      return;
    }
    const layout = splitPane(draft ? { ...split.layout, draft } : split.layout, paneId, side, key);
    showSplit(split.tabRoot, layout);
  },

  moveTabToPane(key: TabKey, paneId: string) {
    const split = currentSplit();
    if (split) showSplit(split.tabRoot, moveTab(split.layout, key, paneId));
  },

  resizeSplit(splitId: string, index: number, delta: number) {
    const split = currentSplit();
    if (split) keepSplit(split.tabRoot, resizeSplit(split.layout, splitId, index, delta));
  },

  /** Where to go when a tab of a split item closes; null leaves the choice to the caller. */
  splitRouteAfterClose(key: TabKey): Route | null {
    const split = currentSplit();
    if (!split || !isSplit(split.layout)) return null;
    const next = tabAfterClose(split.layout, key);
    return next ? routeForTab(get(), split.tabRoot, split.layout, next) : null;
  },

  /** Closes the draft of a split item, with its pane when it was the only tab there. False when the item is not split. */
  closeSplitDraft(): boolean {
    const after = actions.splitRouteAfterClose(DRAFT_TAB);
    if (!after) return false;
    actions.navigate(after, true);
    const split = currentSplit();
    if (split) keepSplit(split.tabRoot, removeTab(split.layout, DRAFT_TAB));
    return true;
  },

  canGoBack() {
    return navIndex > 0;
  },

  canGoForward() {
    return navIndex < navMax;
  },

  goBack() {
    if (navIndex <= 0) return false;
    history.back();
    return true;
  },

  goForward() {
    if (navIndex >= navMax) return false;
    history.forward();
    return true;
  },

  openLightbox(image: LightboxImage) {
    const previous = get().lightbox;
    if (previous?.revokeOnClose && previous.src !== image.src) URL.revokeObjectURL(previous.src);
    set({ lightbox: image });
  },

  closeLightbox() {
    const previous = get().lightbox;
    if (previous?.revokeOnClose) URL.revokeObjectURL(previous.src);
    set({ lightbox: null });
  },

  /** Alt+ArrowUp/Down: previous/next sidebar-listed thread (Active first, then recent). */
  cycleThread(delta: 1 | -1) {
    const order = sidebarOrder();
    if (order.length === 0) return;
    const route = get().route;
    const current = route.view === "thread" ? order.findIndex((thread) => thread.id === route.threadId) : -1;
    const next = order[(current + delta + order.length) % order.length]!;
    if (route.view !== "thread" || next.id !== route.threadId) actions.navigate({ view: "thread", threadId: next.id });
  },

  /** Alt+1..9: jump straight to the nth Active (awaiting_input/error/running) thread. */
  jumpToActive(index: number) {
    const thread = activeThreads()[index];
    if (thread) actions.navigate({ view: "thread", threadId: thread.id });
  },

  openRawDrawer() {
    set({ rightDrawer: { kind: "raw" } });
  },

  openChangesDrawer() {
    saveLastDockTab("changes");
    set({ rightDrawer: { kind: "changes" } });
  },

  openFilesDrawer() {
    saveLastDockTab("files");
    set({ rightDrawer: { kind: "files" } });
  },

  openTerminalDrawer() {
    saveLastDockTab("terminal");
    set({ rightDrawer: { kind: "terminal" } });
  },

  reopenWorkspaceDrawer() {
    const tab = loadLastDockTab();
    if (tab === "changes") actions.openChangesDrawer();
    else if (tab === "terminal") actions.openTerminalDrawer();
    else actions.openFilesDrawer();
  },

  openNewTerminalTab(tabRoot: string, cwd: string, shell?: string, initialCommand?: string) {
    const existing = get().terminalTabs[tabRoot] ?? [];
    const lang = resolvedLanguage(usePrefs.getState().language);
    const used = new Set(existing.map((entry) => entry.title));
    let num = 1;
    while (used.has(translate(lang, "terminal.tabTitleN", { n: num }))) num += 1;
    const now = Date.now();
    const id = `pending-${now}-${Math.random().toString(36).slice(2, 6)}`;
    const tab: TerminalTab = {
      id,
      title: translate(lang, "terminal.tabTitleN", { n: num }),
      cwd,
      createdAt: now,
      ...(shell ? { shell } : {}),
      ...(initialCommand ? { initialCommand } : {}),
    };
    const next = { ...get().terminalTabs, [tabRoot]: [...existing, tab] };
    saveTerminalTabs(next);
    set({ terminalTabs: next });
    actions.navigate({ view: "terminal", tabRoot, terminalId: id, cwd });
  },

  resolveTerminalTab(tabRoot: string, tempId: string, real: { id: string; shell: string; backend: string; persistent: boolean }) {
    const list = get().terminalTabs[tabRoot] ?? [];
    const updated = list.map((t) =>
      t.id === tempId
        ? {
            id: real.id,
            title: t.title,
            cwd: t.cwd,
            shell: real.shell,
            backend: real.backend,
            persistent: real.persistent,
            ...(t.createdAt !== undefined ? { createdAt: t.createdAt } : {}),
          }
        : t,
    );
    const next = { ...get().terminalTabs, [tabRoot]: updated };
    saveTerminalTabs(next);
    const splitLayouts = renameSplitTab(`terminal:${tempId}`, `terminal:${real.id}`);
    const cur = get().route;
    if (cur.view === "terminal" && cur.tabRoot === tabRoot && cur.terminalId === tempId) {
      set({ terminalTabs: next, splitLayouts, route: { ...cur, terminalId: real.id } });
    } else {
      set({ terminalTabs: next, splitLayouts });
    }
  },

  closeTerminalTab(tabRoot: string, terminalId: string) {
    const after = actions.splitRouteAfterClose(`terminal:${terminalId}`);
    const list = get().terminalTabs[tabRoot] ?? [];
    const remaining = list.filter((t) => t.id !== terminalId);
    const next = { ...get().terminalTabs };
    if (remaining.length > 0) next[tabRoot] = remaining;
    else delete next[tabRoot];
    saveTerminalTabs(next);
    set({ terminalTabs: next });
    if (!terminalId.startsWith("pending-")) {
      void client().request("terminal.close", { id: terminalId, kill: true }).catch(() => undefined);
    }
    const cur = get().route;
    if (cur.view === "terminal" && cur.tabRoot === tabRoot && cur.terminalId === terminalId) {
      const nextTerm = remaining.at(-1);
      if (after) {
        actions.navigate(after, true);
      } else if (nextTerm) {
        actions.navigate({ view: "terminal", tabRoot, terminalId: nextTerm.id, cwd: nextTerm.cwd }, true);
      } else if (get().threads[tabRoot]) {
        actions.navigate({ view: "thread", threadId: tabRoot }, true);
      } else {
        actions.navigate({ view: "new", projectPath: tabRoot, agentId: null }, true);
      }
    }
  },

  renameTerminalTab(tabRoot: string, terminalId: string, title: string) {
    const clean = title.trim();
    if (!clean) return;
    const list = get().terminalTabs[tabRoot];
    if (!list) return;
    const cur = list.find((t) => t.id === terminalId);
    if (!cur || cur.title === clean) return;
    const next = { ...get().terminalTabs, [tabRoot]: list.map((t) => (t.id === terminalId ? { ...t, title: clean } : t)) };
    saveTerminalTabs(next);
    set({ terminalTabs: next });
  },

  openNewEditorTab(tabRoot: string, cwd: string, initialFile?: string, { line, standalone }: { line?: number; standalone?: boolean } = {}) {
    const existing = get().editorTabs[tabRoot] ?? [];
    const lang = resolvedLanguage(usePrefs.getState().language);
    const used = new Set(existing.map((entry) => entry.title));
    let num = 1;
    while (used.has(defaultEditorTitle(lang, num))) num += 1;
    const now = Date.now();
    const id = `editor-${now}-${Math.random().toString(36).slice(2, 6)}`;
    const tab: EditorTab = {
      id,
      title: defaultEditorTitle(lang, num),
      cwd,
      files: initialFile ? [initialFile] : [],
      activeFile: initialFile ?? null,
      createdAt: now,
      ...(standalone ? { standalone } : {}),
      ...(line ? { jumpLine: line, jumpCol: 1, jumpSeq: 1 } : {}),
    };
    const next = { ...get().editorTabs, [tabRoot]: [...existing, tab] };
    saveEditorTabs(next);
    set({ editorTabs: next, rightDrawer: { kind: "files" } });
    actions.navigate({ view: "editor", tabRoot, editorId: id, cwd });
  },

  /** Shows a file in the built-in editor beside the current thread, reusing the tab of its folder. */
  openInEditor({ cwd, path, standalone }: EditorLocation, line?: number, threadId?: string | null) {
    const route = get().route;
    const owner = route.view === "thread" ? route.threadId : route.view === "terminal" || route.view === "editor" ? route.tabRoot : threadId;
    if (!owner) {
      actions.openPreviewDrawer(cwd, path, line);
      return;
    }
    const tabRoot = findGroupRoot(getTabGroups(), owner);
    const tabs = (get().editorTabs[tabRoot] ?? []).filter((tab) => tab.cwd === cwd);
    const tab = tabs.find((entry) => route.view === "editor" && entry.id === route.editorId) ?? tabs[0];
    if (tab) actions.openFileInEditorTab(tabRoot, tab.id, cwd, path, line);
    else actions.openNewEditorTab(tabRoot, cwd, path, { line, standalone });
  },

  /** Opens a file an answer names. What the editor cannot edit, and any file on a phone, shows in the preview. */
  async openFileRef(cwd: string | null, path: string, line?: number) {
    const route = get().route;
    const folder = readFolder(cwd, path);
    try {
      const { content, resolvedPath } = await client().request("workspace.readFile", { cwd: folder, path });
      if (get().route !== route) return;
      if (content.kind !== "text" || content.truncated || !matchMedia("(min-width: 48rem)").matches) {
        actions.openPreviewDrawer(folder, path, line);
      } else {
        actions.openInEditor(editorLocation(cwd, path, resolvedPath), line);
      }
    } catch (error) {
      toast.error(errorMessage(error));
    }
  },

  openFileInEditorTab(tabRoot: string, editorId: string, cwd: string, filePath: string, line?: number, col?: number) {
    const list = get().editorTabs[tabRoot] ?? [];
    const target = list.find((entry) => entry.id === editorId);
    if (!target) {
      actions.openNewEditorTab(tabRoot, cwd, filePath, { line });
      return;
    }
    const files = target.files.includes(filePath) ? target.files : [...target.files, filePath];
    const updated: EditorTab = {
      ...target,
      files,
      activeFile: filePath,
      ...(line ? { jumpLine: line, jumpCol: col ?? 1, jumpSeq: (target.jumpSeq ?? 0) + 1 } : {}),
    };
    const next = { ...get().editorTabs, [tabRoot]: list.map((entry) => (entry.id === editorId ? updated : entry)) };
    saveEditorTabs(next);
    set({ editorTabs: next });
    const cur = get().route;
    if (cur.view !== "editor" || cur.editorId !== editorId) {
      actions.navigate({ view: "editor", tabRoot, editorId, cwd });
    }
  },

  closeFileInEditorTab(tabRoot: string, editorId: string, filePath: string) {
    const list = get().editorTabs[tabRoot];
    if (!list) return;
    const next = {
      ...get().editorTabs,
      [tabRoot]: list.map((entry) => {
        if (entry.id !== editorId) return entry;
        const idx = entry.files.indexOf(filePath);
        const files = entry.files.filter((f) => f !== filePath);
        const activeFile = entry.activeFile === filePath ? (files[Math.min(idx, files.length - 1)] ?? null) : entry.activeFile;
        return { ...entry, files, activeFile };
      }),
    };
    saveEditorTabs(next);
    set({ editorTabs: next });
  },

  closeEditorTab(tabRoot: string, editorId: string) {
    const lang = resolvedLanguage(usePrefs.getState().language);
    if (hasEditorDrafts(editorId) && !window.confirm(translate(lang, "editor.confirmCloseTab"))) {
      return;
    }
    clearEditorDrafts(editorId);
    const after = actions.splitRouteAfterClose(`editor:${editorId}`);
    const list = get().editorTabs[tabRoot] ?? [];
    const remaining = list.filter((entry) => entry.id !== editorId);
    const next = { ...get().editorTabs };
    if (remaining.length > 0) next[tabRoot] = remaining;
    else delete next[tabRoot];
    saveEditorTabs(next);
    set({ editorTabs: next });
    const cur = get().route;
    if (cur.view === "editor" && cur.tabRoot === tabRoot && cur.editorId === editorId) {
      const nextEd = remaining.at(-1);
      if (after) {
        actions.navigate(after, true);
      } else if (nextEd) {
        actions.navigate({ view: "editor", tabRoot, editorId: nextEd.id, cwd: nextEd.cwd }, true);
      } else if (get().threads[tabRoot]) {
        actions.navigate({ view: "thread", threadId: tabRoot }, true);
      } else {
        actions.navigate({ view: "new", projectPath: tabRoot, agentId: null }, true);
      }
    }
  },

  toggleChangesDrawer() {
    if (get().rightDrawer?.kind === "changes") {
      set({ rightDrawer: null });
    } else {
      saveLastDockTab("changes");
      set({ rightDrawer: { kind: "changes" } });
    }
  },

  openChildrenDrawer(parentId: string) {
    set({ rightDrawer: { kind: "children", parentId } });
    void loadChildren(parentId).catch(() => undefined);
  },

  openChildDrawer(threadId: string, fromParentId?: string) {
    set({ rightDrawer: fromParentId ? { kind: "child", threadId, fromParentId } : { kind: "child", threadId } });
  },

  /** Every session linked to a parent, including ones no tool call points at. */
  fetchChildren(parentId: string): Promise<ThreadSummary[]> {
    return loadChildren(parentId);
  },

  toggleSidebar() {
    setSidebarCollapsed(!usePrefs.getState().sidebarCollapsed);
  },

  markSeen(threadId: string) {
    clearUnread(threadId);
  },

  restoreUnread(threadId: string) {
    const thread = get().threads[threadId];
    if (!thread || thread.archived || thread.parent || isThreadVisible(threadId) || get().unreadCompleted[threadId]) return;
    setUnread(threadId);
  },

  /** Marks a thread to come back to; opening it again clears the mark. */
  markUnread(threadId: string) {
    const route = get().route;
    keptUnread = route.view === "thread" && route.threadId === threadId ? threadId : keptUnread;
    if (!get().unreadCompleted[threadId]) setUnread(threadId);
  },

  closeDrawer() {
    set({ rightDrawer: null });
  },

  toggleRawDrawer() {
    set({ rightDrawer: get().rightDrawer?.kind === "raw" ? null : { kind: "raw" } });
  },

  clearResumedThread(threadId: string) {
    if (resumedThreadId === threadId) resumedThreadId = null;
    if (recovery) {
      if (recovery.threadId === threadId) {
        recovery.threadId = null;
        saveRecovery(true);
      }
      return;
    }
    try {
      if (localStorage.getItem(LAST_THREAD_KEY) === threadId) {
        localStorage.removeItem(LAST_THREAD_KEY);
      }
    } catch {
      // Ignore storage errors.
    }
  },

  openThread(threadId: string, force = false): Promise<void> {
    if (!force && get().open[threadId]) return Promise.resolve();
    const inflight = opening.get(threadId);
    if (inflight && !force) return inflight;
    const generation = (generations.get(threadId) ?? 0) + 1;
    generations.set(threadId, generation);
    const promise = (async () => {
      if (!force && !initialListsDone && !get().threadsLoaded) {
        await waitForInitialLists();
        if (generations.get(threadId) !== generation) return;
        if (closeAfterOpen.has(threadId)) {
          closeAfterOpen.delete(threadId);
          return;
        }
      }
      const result = await client().request("threads.open", { threadId, limit: 200, collapsed: true });
      if (generations.get(threadId) !== generation) return;
      if (resumedThreadId === threadId) resumedThreadId = null;
      if (closeAfterOpen.has(threadId)) {
        closeAfterOpen.delete(threadId);
        void client().request("threads.close", { threadId }).catch(() => undefined);
        return;
      }
      set({
        open: {
          ...get().open,
          [threadId]: {
            summary: result.thread,
            items: sortItems(result.items),
            hasMore: result.hasMore,
            seq: result.seq,
            options: result.options,
            commands: result.commands,
            usage: result.usage,
            queue: result.queue ?? [],
            sideAnswers: result.sideAnswers ?? get().open[threadId]?.sideAnswers ?? [],
            scrollSignal: get().open[threadId]?.scrollSignal ?? 0,
            loadingOlder: false,
          },
        },
        threads: { ...get().threads, [threadId]: result.thread },
      });
      const route = get().route;
      if (route.view === "thread" && route.threadId === threadId) rememberRoute(route);
      missingChildrenFetched.delete(threadId);
      if (result.thread.childCount > 0) {
        void loadChildren(threadId).catch(() => undefined);
      } else {
        syncMissingChildren(threadId, result.items);
      }
      const openedAgent = get().agents.find((entry) => entry.id === result.thread.agentId);
      if (openedAgent?.installed && !openedAgent.capabilities.resume) {
        void fetchAgents(false);
      }
    })()
      .catch((error) => {
        const disconnected = error instanceof RpcFailure && error.code === "disconnected";
        if (!disconnected && (generations.get(threadId) !== generation || !abandonResume(threadId, error))) {
          toast.error(errorMessage(error));
        }
        throw error;
      })
      .finally(() => {
        if (opening.get(threadId) === promise) opening.delete(threadId);
      });
    opening.set(threadId, promise);
    return promise;
  },

  /** Keeps a thread open while at least one view shows it. */
  retain(threadId: string) {
    refs.set(threadId, (refs.get(threadId) ?? 0) + 1);
    closeAfterOpen.delete(threadId);
    void actions.openThread(threadId).catch(() => undefined);
  },

  release(threadId: string) {
    const count = (refs.get(threadId) ?? 1) - 1;
    if (count > 0) {
      refs.set(threadId, count);
      return;
    }
    refs.delete(threadId);
    setTimeout(() => {
      if (!refs.has(threadId)) actions.closeThread(threadId);
    }, 0);
  },

  closeThread(threadId: string) {
    if (opening.has(threadId)) {
      closeAfterOpen.add(threadId);
      return;
    }
    if (!get().open[threadId]) return;
    const open = { ...get().open };
    delete open[threadId];
    missingChildrenFetched.delete(threadId);
    set({ open });
    void client().request("threads.close", { threadId }).catch(() => undefined);
  },

  /** Fetches the previous page of items. Drops results if the thread reopened, or if the reader left
   * history and keeping the page would push the latest items out. */
  async loadOlder(threadId: string, wanted: () => boolean = () => true, keepLatest = false): Promise<"loaded" | "failed" | "skipped"> {
    const thread = timelineThread(get().open[threadId]);
    if (!thread || thread.loadingNewer || !thread.hasMore || thread.loadingOlder || (keepLatest && thread.history)) return "skipped";
    const before = thread.items[0]?.ordinal ?? Number.MAX_SAFE_INTEGER;
    const generation = generations.get(threadId);
    patchOpen(threadId, () => ({ loadingOlder: true }));
    try {
      const result = await client().request("threads.items", { threadId, before, limit: HISTORY_PAGE, collapsed: true });
      if (generations.get(threadId) !== generation) return "skipped";
      const latest = get().open[threadId];
      const evictsLatest = !!latest?.history || (latest?.items.length ?? 0) + result.items.length > MAX_LOADED;
      if (evictsLatest && !wanted()) {
        patchOpen(threadId, () => ({ loadingOlder: false }));
        return "skipped";
      }
      patchOpen(threadId, (current) => {
        if (!current.history !== !thread.history) return { loadingOlder: false };
        const base = current.history?.items ?? current.items;
        if (base[0]?.ordinal !== before) return { loadingOlder: false };
        const known = new Set(base.map((item) => item.id));
        const items = [...result.items.filter((item) => !known.has(item.id)), ...base];
        if (thread.history || items.length > MAX_LOADED) {
          if (keepLatest) return { loadingOlder: false };
          const older = items.slice(0, MAX_WINDOW);
          const lastOlder = older.at(-1);
          if (!lastOlder) return { loadingOlder: false };
          const tail = thread.history ? current.items : current.items.filter((item) => item.ordinal > lastOlder.ordinal);
          return { items: tail, hasMore: true, history: { items: older, hasMore: result.hasMore }, loadingOlder: false };
        }
        return {
          items,
          hasMore: result.hasMore,
          loadingOlder: false,
        };
      });
      syncMissingChildren(threadId, result.items);
      return "loaded";
    } catch (error) {
      if (generations.get(threadId) !== generation) return "skipped";
      patchOpen(threadId, () => ({ loadingOlder: false }));
      if (!wanted()) return "skipped";
      toast.error(errorMessage(error));
      return "failed";
    }
  },

  /** Reads the first few of these collapsed calls in full. Call again with what is still collapsed
   * as each arrives: reads already under way are shared, and the next ones take the free places. */
  loadToolBodies(threadId: string, itemIds: string[]): Promise<unknown> {
    return Promise.all(itemIds.slice(0, TOOL_BODY_READS).map((itemId) => actions.loadToolBody(threadId, itemId)));
  },

  /** Reads one tool call in full and puts it in place of the collapsed one. */
  loadToolBody(threadId: string, itemId: string): Promise<void> {
    const key = `${threadId}\n${itemId}`;
    const pending = toolBodies.get(key);
    if (pending) return pending;
    const request = client()
      .request("threads.item", { threadId, itemId })
      .then(({ item }) => {
        const fill = (items: Item[]) =>
          items.some((current) => current.id === itemId && omittedBody(current))
            ? items.map((current) => (current.id === itemId ? item : current))
            : items;
        patchOpen(threadId, (thread) => ({
          items: fill(thread.items),
          ...(thread.history ? { history: { ...thread.history, items: fill(thread.history.items) } } : {}),
        }));
      })
      .finally(() => toolBodies.delete(key));
    toolBodies.set(key, request);
    return request;
  },

  followLatest(threadId: string) {
    if (get().open[threadId]?.history) patchOpen(threadId, () => ({ history: undefined, loadingNewer: false }));
  },

  async loadNewer(threadId: string, beforeCommit?: () => void): Promise<"loaded" | "failed" | "skipped"> {
    const thread = get().open[threadId];
    const history = thread?.history;
    if (!thread || !history || thread.loadingOlder || thread.loadingNewer) return "skipped";
    const lastHistory = history.items.at(-1);
    const firstTail = thread.items[0];
    if (!lastHistory || !firstTail) {
      actions.followLatest(threadId);
      return "skipped";
    }
    const after = lastHistory.ordinal;
    const before = firstTail.ordinal;
    const generation = generations.get(threadId);
    patchOpen(threadId, () => ({ loadingNewer: true }));
    try {
      const page = await client().request("threads.items", { threadId, before, after, limit: HISTORY_PAGE, collapsed: true });
      if (generations.get(threadId) !== generation) return "skipped";
      const latest = get().open[threadId];
      const window = latest?.history;
      if (!latest || window?.items.at(-1)?.ordinal !== after || latest.items[0]?.ordinal !== before) {
        patchOpen(threadId, () => ({ loadingNewer: false }));
        return "skipped";
      }
      beforeCommit?.();
      const knownHistory = new Set(window.items.map((item) => item.id));
      const appended = page.items.filter((item) => !knownHistory.has(item.id));
      const combined = [...window.items, ...appended];
      patchOpen(threadId, (current) => {
        if (!page.hasMore) {
          const knownTail = new Set(current.items.map((item) => item.id));
          const items = [...combined.filter((item) => !knownTail.has(item.id)), ...current.items];
          return { history: undefined, items, hasMore: window.hasMore, loadingNewer: false };
        }
        return {
          history: { items: combined.slice(-MAX_WINDOW), hasMore: window.hasMore || combined.length > MAX_WINDOW },
          loadingNewer: false,
        };
      });
      syncMissingChildren(threadId, appended);
      return "loaded";
    } catch (error) {
      patchOpen(threadId, () => ({ loadingNewer: false }));
      toast.error(errorMessage(error));
      return "failed";
    }
  },

  async loadThrough(threadId: string, ordinal: number, wanted: () => boolean) {
    const generation = generations.get(threadId);
    const thread = get().open[threadId];
    if (!thread || thread.history?.items.some((item) => item.ordinal === ordinal)) return;
    const tail = thread.items[0]?.ordinal;
    if (tail === undefined || tail <= ordinal || !thread.hasMore) {
      actions.followLatest(threadId);
      return;
    }
    let before = Math.min(tail, ordinal + HISTORY_PAGE / 2 + 1);
    let page = await client().request("threads.items", { threadId, before, limit: HISTORY_PAGE, collapsed: true });
    if (!wanted() || generations.get(threadId) !== generation) return;
    if (page.items.length > 0 && page.items[0]!.ordinal > ordinal && page.hasMore) {
      before = Math.min(tail, ordinal + 1);
      page = await client().request("threads.items", { threadId, before, limit: HISTORY_PAGE, collapsed: true });
      if (!wanted() || generations.get(threadId) !== generation) return;
    }
    if (!page.items.length) return;
    patchOpen(threadId, (current) => {
      if (current.items[0]?.ordinal !== tail) return {};
      if (before === tail && current.items.length < MAX_WINDOW) {
        const known = new Set(current.items.map((item) => item.id));
        return {
          history: undefined,
          hasMore: page.hasMore,
          items: [...page.items.filter((item) => !known.has(item.id)), ...current.items],
        };
      }
      return { history: page, items: current.items.slice(-200), hasMore: true };
    });
    syncMissingChildren(threadId, page.items);
  },

  openFind(threadId: string, query?: string, target: string | null = null) {
    const current = get().find;
    const kept = current?.threadId === threadId ? current.query : "";
    set({ find: { threadId, query: query ?? kept, target, focus: (current?.focus ?? 0) + 1 } });
  },

  setFindQuery(query: string) {
    const current = get().find;
    if (current) set({ find: { ...current, query, target: null } });
  },

  closeFind() {
    if (get().find) set({ find: null });
  },

  /** Takes the draft out of the composer at once and hands it to `deliver`. It comes back when it
   * could not be sent or the user takes it back. */
  async sendDraft(key: string, deliver: (content: ContentBlock[]) => Promise<void>) {
    const { [key]: draft, ...drafts } = get().drafts;
    if (!draft || isSending(get(), key)) return;
    const summary = get().threads[key] ?? get().open[key]?.summary;
    const running = summary?.status === "running" || summary?.status === "awaiting_input";
    const id = randomId();
    const outgoing: Outgoing = {
      id,
      draft,
      since: Date.now(),
      stage: "uploading",
      starting: !summary?.live,
      after: running ? null : lastUserOrdinal(get().open[key]),
    };
    set({ drafts, outgoing: { ...get().outgoing, [key]: outgoing } });
    patchOpen(key, (thread) => ({ history: undefined, loadingNewer: false, scrollSignal: thread.scrollSignal + 1 }));
    try {
      const images = await Promise.all(
        draft.attachments.map(async (image) => attachmentBlock(await actions.uploadAttachment(image), image.mimeType)),
      );
      if (get().outgoing[key]?.id !== id) return;
      patchOutgoing(key, id, { stage: "requested" });
      await deliver([
        ...(draft.text.trim() ? [{ type: "text" as const, text: draft.text }] : []),
        ...images,
        ...[...new Set([
          ...draft.mentioned.filter((path) => draft.text.includes(`@${path}`)),
          ...draft.files,
        ])].map((path) => ({ type: "file" as const, path, name: basename(path) })),
      ]);
      patchOutgoing(key, id, running ? null : { stage: "delivered" });
      setTimeout(() => patchOutgoing(key, id, null), DELIVERED_MS);
      persistDrafts(key);
    } catch (error) {
      if (get().outgoing[key]?.id !== id) return;
      returnOutgoing(key, id);
      if (!(error instanceof RpcFailure && error.code === "cancelled")) toast.error(attachmentErrorMessage(error));
    }
  },

  /** Takes a message back while its agent is still starting. Too late once the agent has it. */
  async cancelSend(key: string) {
    const outgoing = get().outgoing[key];
    if (outgoing?.stage === "uploading") {
      returnOutgoing(key, outgoing.id);
      return;
    }
    const attempt = sendAttempts.get(key);
    if (outgoing?.stage !== "requested" || !attempt) return;
    try {
      takenBack.add(attempt.id);
      const { cancelled } = await client().request("threads.cancelSend", { clientMessageId: attempt.id });
      if (!cancelled) takenBack.delete(attempt.id);
    } catch (error) {
      takenBack.delete(attempt.id);
      toast.error(errorMessage(error));
    }
  },

  async send(threadId: string, content: ContentBlock[]) {
    await submitDraft(threadId, threadId, (receipt) =>
      client().request("threads.send", { threadId, content, ...receipt }),
    );
  },

  async forkThread(
    threadId: string,
    turnId?: string,
    draft?: ContentBlock[],
  ): Promise<{ thread: ThreadSummary; restoredImages: boolean } | null> {
    try {
      const result = await client().request("threads.fork", { threadId, ...(turnId ? { turnId } : {}) });
      set({ threads: { ...get().threads, [result.thread.id]: result.thread } });
      addTabToGroup(threadId, result.thread.id, threadId);
      const restoredImages = draft ? actions.restoreDraft(result.thread.id, draft) : true;
      actions.navigate({ view: "thread", threadId: result.thread.id });
      return { thread: result.thread, restoredImages };
    } catch (error) {
      toast.error(errorMessage(error));
      return null;
    }
  },

  async cancelQueued(threadId: string, queueId: string) {
    try {
      const content = await takeQueued(threadId, queueId);
      if (content.length === 0) return;
      actions.restoreDraft(threadId, content);
      requestAnimationFrame(() => {
        const area = document.querySelector<HTMLTextAreaElement>(`textarea[data-composer="${CSS.escape(threadId)}"]`);
        if (area && !area.disabled) {
          area.focus();
          area.setSelectionRange(area.value.length, area.value.length);
        }
      });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  },

  async start(agentId: string, cwd: string, content: ContentBlock[], options: Record<string, string>, tabRoot?: string | null, navigateOnStart = true) {
    const target = JSON.stringify([agentId, cwd, Object.entries(options).sort()]);
    const key = newDraftKey(cwd);
    const { thread } = await submitDraft(key, target, (receipt) =>
      client().request("threads.start", { agentId, cwd, content, options, ...receipt }),
    );
    showStarted(thread, key, tabRoot, navigateOnStart);
    return thread;
  },

  async startTeam(team: TeamSetup, cwd: string, content: ContentBlock[], tabRoot?: string | null, navigateOnStart = true) {
    const key = newDraftKey(cwd);
    const { thread } = await submitDraft(key, JSON.stringify(["team", cwd, team]), (receipt) =>
      client().request("teams.start", { team, cwd, content, ...receipt }),
    );
    showStarted(thread, key, tabRoot, navigateOnStart);
    return thread;
  },

  /** Continues a thread as the first member of a multi-agent session, which takes its place. */
  async createTeam(threadId: string, team: TeamSetup) {
    const { thread } = await client().request("teams.create", { threadId, team });
    const { [threadId]: draft, ...drafts } = get().drafts;
    if (draft) {
      set({ drafts: { ...drafts, [thread.id]: draft } });
      persistDrafts(thread.id, threadId);
    }
    showInPlaceOf(threadId, thread);
    return thread;
  },

  async updateTeam(threadId: string, team: TeamSetup) {
    const updated = await client().request("teams.update", { threadId, team });
    set({ teams: { ...get().teams, [threadId]: updated } });
  },

  /** Dissolves a team, keeping one member's session as the single agent's. */
  async dissolveTeam(threadId: string, memberId: string) {
    const draft = get().drafts[threadId];
    const route = get().route;
    const { thread } = await client().request("teams.dissolve", { threadId, memberId });
    if (draft) {
      set({ drafts: { ...get().drafts, [thread.id]: draft } });
      persistDrafts(thread.id, threadId);
    }
    showInPlaceOf(threadId, thread);
    const now = get().route;
    if (now.view === "empty" && route.view === "thread" && route.threadId === threadId) {
      actions.navigate({ view: "thread", threadId: thread.id }, true);
    }
    return thread;
  },

  async decideHandoff(threadId: string, decision: { to?: string; dismiss?: boolean }) {
    try {
      await client().request("teams.handoff", { threadId, dismiss: false, ...decision });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  },

  async handoff(fromThreadId: string, agentId: string, content: ContentBlock[], options: Record<string, string>) {
    const target = JSON.stringify([fromThreadId, agentId, Object.entries(options).sort()]);
    const { thread } = await submitDraft(fromThreadId, target, (receipt) =>
      client().request("threads.handoff", { fromThreadId, agentId, content, options, ...receipt }),
    );
    showInPlaceOf(fromThreadId, thread);
    return thread;
  },

  /** Starts a session that works for this one. The conversation here stays as it is. */
  async delegate(parentId: string, agentId: string, content: ContentBlock[], options: Record<string, string>, worktree = false) {
    const sent = get().outgoing[parentId];
    if (sent) patchOutgoing(parentId, sent.id, { after: null });
    const target = JSON.stringify(["delegate", parentId, agentId, worktree, Object.entries(options).sort()]);
    const { thread } = await submitDraft(parentId, target, (receipt) =>
      client().request("threads.delegate", { parentId, agentId, content, options, ...(worktree ? { worktree } : {}), ...receipt }),
    );
    mergeSummaries([thread]);
    const folder = get().threads[parentId]?.cwd;
    if (worktree && thread.cwd && folder) {
      const mainRoot = get().worktrees[folder]?.mainRoot;
      const project = get().projects.find(({ path }) => samePath(path, folder)) ?? get().projects.find(({ path }) => samePath(path, mainRoot));
      for (const script of project?.scripts.filter((entry) => entry.autoRun) ?? []) {
        void actions.runProjectScript(project!.path, script, thread.id, thread.cwd, false);
      }
    }
    if (!refs.has(thread.id) && !opening.has(thread.id) && !get().open[thread.id]) {
      void client().request("threads.close", { threadId: thread.id }).catch(() => undefined);
    }
    return thread;
  },

  /** Stopping drops the queue, so its messages go back to the composer first. */
  async interrupt(threadId: string) {
    try {
      const queue = get().open[threadId]?.queue ?? [];
      const taken = await Promise.allSettled(queue.map(({ id }) => takeQueued(threadId, id)));
      for (const result of taken.reverse()) {
        if (result.status === "fulfilled" && result.value.length > 0) actions.restoreDraft(threadId, result.value);
      }
      await client().request("threads.interrupt", { threadId });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  },

  async respond(threadId: string, requestId: string, resolution: RequestResolution) {
    await client()
      .request("threads.respond", { threadId, requestId, resolution })
      .catch((error) => toast.error(errorMessage(error)));
  },

  async setOption(threadId: string, optionId: string, value: string, allowBackgroundRelease = false): Promise<boolean> {
    patchOpen(threadId, (thread) => ({
      options: thread.options.map((option) => (option.id === optionId ? { ...option, currentValue: value } : option)),
    }));
    const submitted = get().open[threadId]?.options;
    try {
      const { options } = await client().request("threads.setOption", {
        threadId,
        optionId,
        value,
        ...(allowBackgroundRelease ? { allowBackgroundRelease } : {}),
      });
      patchOpen(threadId, (thread) => thread.options === submitted ? { options } : {});
      return options.some((option) => option.id === optionId && option.currentValue === value);
    } catch (error) {
      if (get().open[threadId]?.options === submitted) void actions.openThread(threadId, true);
      if (!allowBackgroundRelease && error instanceof RpcFailure && error.code === "background_work") {
        return new Promise<boolean>((resolve) => {
          const answer = (proceed: boolean) => resolve(proceed ? actions.setOption(threadId, optionId, value, true) : false);
          showDetachPrompt({ threadId, kind: "reload", message: "", answer });
        });
      }
      toast.error(errorMessage(error));
      return false;
    }
  },

  async updateThread(threadId: string, patch: { title?: string; archived?: boolean; pinned?: boolean; autoDeny?: boolean }): Promise<boolean> {
    try {
      const { thread } = await client().request("threads.update", { threadId, ...patch });
      mergeSummaries([thread]);
      return true;
    } catch (error) {
      toast.error(errorMessage(error));
      return false;
    }
  },

  /** Permanently deletes the session through its agent's own interface. */
  async deleteThread(threadId: string, childIds: string[]): Promise<boolean> {
    const nextRoot = getGroupTabs(getTabGroups(), threadId).find((id) => id !== threadId);
    const editors = nextRoot ? [] : (get().editorTabs[threadId] ?? []);
    if (editors.some((tab) => hasEditorDrafts(tab.id)) && !window.confirm(translate(resolvedLanguage(usePrefs.getState().language), "editor.confirmCloseTab"))) return false;
    try {
      await client().request("threads.delete", { threadId, childIds });
    } catch (error) {
      toast.error(errorMessage(error));
      return false;
    }
    const route = get().route;
    if ((route.view === "terminal" || route.view === "editor") && [threadId, ...childIds].includes(route.tabRoot)) {
      actions.navigate(route.tabRoot === threadId && nextRoot ? { ...route, tabRoot: nextRoot } : { view: "empty" }, true);
    }
    for (const { tabRoot, tab } of tabsLostWith(getTabGroups(), get().terminalTabs, [threadId, ...childIds])) actions.closeTerminalTab(tabRoot, tab.id);
    for (const tab of editors) clearEditorDrafts(tab.id);
    const editorTabs = moveTabs(get().editorTabs, threadId, nextRoot);
    const terminalTabs = moveTabs(get().terminalTabs, threadId, nextRoot);
    saveEditorTabs(editorTabs);
    saveTerminalTabs(terminalTabs);
    set({ editorTabs, terminalTabs });
    removeThreadFromGroups(threadId);
    if (route.view === "thread" && route.threadId === threadId) actions.navigate({ view: "empty" }, true);
    return true;
  },

  async acknowledgeFailure(threadId: string, failureId: string) {
    try {
      const { thread } = await client().request("threads.acknowledgeFailure", { threadId, failureId });
      const current = get().threads[threadId] ?? get().open[threadId]?.summary;
      if (current?.unseenFailureId === failureId) mergeSummaries([thread]);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  },

  refreshGitStatus(cwd: string): Promise<GitStatusResult | null> {
    const inflight = gitInflight.get(cwd);
    if (inflight) return inflight;
    const promise = client()
      .request("workspace.gitStatus", { cwd })
      .then((status) => {
        const { [cwd]: _, ...gitStatusErrors } = get().gitStatusErrors;
        set({ gitStatus: { ...get().gitStatus, [cwd]: status }, gitStatusErrors });
        return status;
      })
      .catch((error) => {
        set({ gitStatusErrors: { ...get().gitStatusErrors, [cwd]: errorMessage(error) } });
        return null;
      })
      .finally(() => gitInflight.delete(cwd));
    gitInflight.set(cwd, promise);
    return promise;
  },

  setWorktrees(cwd: string, result: WorktreesResult) {
    const next = { ...get().worktrees, [cwd]: result };
    for (const wt of result.worktrees) {
      next[wt.path] = result;
    }
    set({ worktrees: next });
  },

  refreshWorktrees(cwd: string): Promise<WorktreesResult | null> {
    const inflight = worktreeInflight.get(cwd);
    if (inflight) return inflight;
    const promise = client()
      .request("workspace.worktrees", { cwd })
      .then((result) => {
        actions.setWorktrees(cwd, result);
        return result;
      })
      .catch(() => null)
      .finally(() => worktreeInflight.delete(cwd));
    worktreeInflight.set(cwd, promise);
    return promise;
  },

  async rollbackThread(threadId: string, beforeTurnId: string, lastSeenUserMessageId: string, content: ContentBlock[], allowBackgroundRelease: boolean) {
    const previous = get().drafts[threadId] ?? emptyDraft;
    const previousAttempt = sendAttempts.get(threadId);
    const wasUnconfirmed = get().unconfirmedDrafts[threadId];
    const restoredImages = actions.restoreDraft(threadId, content);
    const preserved = get().drafts[threadId];
    try {
      const result = await client().request("threads.rollback", {
        threadId, beforeTurnId, lastSeenUserMessageId,
        ...(allowBackgroundRelease ? { allowBackgroundRelease } : {}),
      });
      applySnapshot(threadId, result);
      const cwd = result.thread.cwd;
      if (cwd) void actions.refreshGitStatus(cwd);
      return { keepDraft: true, restoredImages };
    } catch (error) {
      const background = error instanceof RpcFailure && error.code === "background_work";
      if (!background) toast.error(errorMessage(error));
      const rejected = error instanceof RpcFailure && [
        "bad_request", "busy", "background_work", "not_found", "not_resumable", "auth_required", "unauthorized",
      ].includes(error.code);
      if (rejected && sameDraft(get().drafts[threadId], preserved)) {
        actions.updateDraft(threadId, () => previous);
        if (previousAttempt) {
          sendAttempts.set(threadId, previousAttempt);
          persistDrafts(threadId);
        }
        if (wasUnconfirmed) set({ unconfirmedDrafts: { ...get().unconfirmedDrafts, [threadId]: true } });
      }
      return { keepDraft: !rejected, restoredImages, background };
    }
  },

  openSideDrawer() {
    set({ rightDrawer: { kind: "side" } });
  },

  setSideDraft(threadId: string, text: string) {
    const { [threadId]: _, ...rest } = get().sideDrafts;
    set({ sideDrafts: text ? { ...rest, [threadId]: text } : rest });
  },

  /** Adds a quote to the end of the side question box and opens the side panel. */
  quoteAside(threadId: string, quote: string) {
    const current = get().sideDrafts[threadId] ?? "";
    const { text } = insertBlock(current, current.length, current.length, quote);
    set({ sideDrafts: { ...get().sideDrafts, [threadId]: text }, rightDrawer: { kind: "side" } });
  },

  clearSide(threadId: string) {
    const { [threadId]: _, ...sideQuestions } = get().sideQuestions;
    set({ sideQuestions });
    if (!get().open[threadId]?.sideAnswers.length) return;
    client()
      .request("threads.clearSideAnswers", { threadId })
      .then(() => patchOpen(threadId, () => ({ sideAnswers: [] })))
      .catch((error: unknown) => toast.error(errorMessage(error)));
  },

  askSide(threadId: string, question: string): boolean {
    const entries = get().sideQuestions[threadId] ?? [];
    if (entries.some((entry) => entry.error === null)) return false;
    const earlier = entries.filter((entry) => entry.question !== question).slice(-19);
    const id = ++sideQuestionSeq;
    set({ sideQuestions: { ...get().sideQuestions, [threadId]: [...earlier, { id, question, error: null }] } });
    const settle = (error: string | null) => {
      const settled = (get().sideQuestions[threadId] ?? []).flatMap((entry) =>
        entry.id !== id ? [entry] : error === null ? [] : [{ ...entry, error }],
      );
      set({ sideQuestions: { ...get().sideQuestions, [threadId]: settled } });
    };
    client()
      .request("threads.sideQuestion", { threadId, question })
      .then(({ answer }) => {
        settle(null);
        // The core reports the answer it kept just before this. Older ones keep none.
        if (get().open[threadId]?.sideAnswers.some((side) => side.question === question && side.answer === answer)) return;
        patchOpen(threadId, ({ sideAnswers }) => ({
          sideAnswers: [...sideAnswers, { id: `local:${id}`, ts: Date.now(), question, answer }],
        }));
      })
      .catch((error: unknown) => {
        if (!get().sideQuestions[threadId]?.some((entry) => entry.id === id)) return;
        if (!get().sideDrafts[threadId]) actions.setSideDraft(threadId, question);
        const message = errorMessage(error);
        settle(message.includes("sample timed out") ? translate(resolvedLanguage(usePrefs.getState().language), "side.timeout") : message);
      });
    return true;
  },

  async rewindFiles(threadId: string, userMessageId: string, dryRun: boolean): Promise<RewindFilesResult> {
    const result = await client().request("threads.rewindFiles", { threadId, userMessageId, dryRun });
    if (!dryRun && result.canRewind) {
      const cwd = threadCwd(threadId);
      if (cwd) void actions.refreshGitStatus(cwd);
    }
    return result;
  },

  openPreviewDrawer(cwd: string, path: string, line?: number) {
    set({ rightDrawer: { kind: "preview", cwd, path, ...(line ? { line } : {}) } });
  },

  async openExternal(cwd: string, target: OpenTarget, path?: string, line?: number) {
    await client()
      .request("workspace.openExternal", { cwd, target, ...(path ? { path } : {}), ...(line ? { line } : {}) })
      .catch((error) => toast.error(errorMessage(error)));
  },

  async attach(threadId: string) {
    if (get().attaching[threadId]) return;
    set({ attaching: { ...get().attaching, [threadId]: true } });
    try {
      await client().request("threads.attach", { threadId });
      toast.info(translate(resolvedLanguage(usePrefs.getState().language), "thread.attached"));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      const { [threadId]: _, ...attaching } = get().attaching;
      set({ attaching });
    }
  },
  async detach(threadId: string, force = false): Promise<boolean> {
    try {
      await client().request("threads.detach", force ? { threadId, force } : { threadId });
      return true;
    } catch (error) {
      if (!force && error instanceof RpcFailure && error.code === "background_work") {
        showDetachPrompt({ threadId, message: error.message });
      } else {
        toast.error(errorMessage(error));
      }
      return false;
    }
  },

  dismissDetachPrompt(proceed = false) {
    const prompt = get().detachPrompt;
    useStore.setState({ detachPrompt: null });
    prompt?.answer?.(proceed);
  },

  async addProject(path: string) {
    const project = await client().request("projects.add", { path });
    if (!get().projects.some((p) => p.path === project.path)) set({ projects: [...get().projects, project] });
    return project;
  },

  /** Next page of the flat, newest-first list. */
  async loadMoreThreads() {
    const cursor = get().threadsCursor;
    if (!cursor || get().loadingMore) return;
    set({ loadingMore: true });
    try {
      const page = await client().request("threads.list", { ...rootListParams(), limit: FIRST_PAGE, cursor });
      mergeSummaries(page.threads);
      set({ threadsCursor: page.nextCursor });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      set({ loadingMore: false });
    }
  },

  /** More threads of one project, independent of the flat list. */
  async loadProjectThreads(path: string) {
    const cursors = get().projectCursors;
    if (cursors[path] === null || get().loadingMore) return;
    set({ loadingMore: true });
    try {
      const cursor = cursors[path];
      const page = await client().request("threads.list", {
        projectPath: path,
        ...rootListParams(),
        limit: PROJECT_PAGE,
        ...(cursor ? { cursor } : {}),
      });
      mergeSummaries(page.threads);
      set({ projectCursors: { ...get().projectCursors, [path]: page.nextCursor } });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      set({ loadingMore: false });
    }
  },

  refreshAgents() {
    return fetchAgents(true);
  },

  async archiveProjectThreads(path: string, threadIds?: string[]) {
    return client().request("projects.archiveThreads", { path, threadIds });
  },

  async setThreadsArchived(threadIds: string[], archived: boolean) {
    const failed: string[] = [];
    let firstError: string | null = null;
    for (const threadId of threadIds) {
      try {
        const { thread } = await client().request("threads.update", { threadId, archived });
        mergeSummaries([thread]);
      } catch (error) {
        failed.push(threadId);
        firstError ??= errorMessage(error);
      }
    }
    return { failed, firstError };
  },
  /** Resolves to false when the folder stays listed because sessions still point at it. */
  async removeProject(path: string) {
    await client().request("projects.remove", { path });
    const { projects } = await client().request("projects.list", {});
    set({ projects });
    return !projects.some((project) => project.path === path);
  },

  async updateProject(path: string, patch: { name?: string; pinned?: boolean; hidden?: boolean }) {
    try {
      const project = await client().request("projects.update", { path, ...patch });
      set({ projects: get().projects.map((p) => (p.path === path ? project : p)) });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  },

  async setProjectScripts(path: string, scripts: ProjectScript[]) {
    const project = await client().request("projects.setScripts", { path, scripts });
    set({ projects: get().projects.map((p) => (p.path === path ? project : p)) });
    return project;
  },

  /** Starts a workspace script in a persistent terminal tab. The command is user configured and
   * runs in the shell, never through an agent. */
  async runProjectScript(projectPath: string, script: ProjectScript, tabRoot: string, cwd = projectPath, focus = true) {
    try {
      const created = await client().request("terminal.create", {
        cwd,
        cols: 120,
        rows: 32,
        shell: null,
        attachId: null,
        name: script.name,
      });
      if (script.command.trim()) {
        await client().request("terminal.input", { id: created.id, data: `${script.command.trim()}\r` });
      }
      const tab: TerminalTab = {
        id: created.id,
        title: script.name,
        cwd,
        shell: created.shell,
        backend: created.backend,
        persistent: created.persistent,
      };
      const next = { ...get().terminalTabs, [tabRoot]: [...(get().terminalTabs[tabRoot] ?? []), tab] };
      saveTerminalTabs(next);
      set({ terminalTabs: next });
      if (focus) actions.navigate({ view: "terminal", tabRoot, terminalId: created.id, cwd });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  },

  /** Records an explicit choice so the default expand rule no longer applies to this project. */
  toggleProject(path: string, currentlyCollapsed: boolean) {
    const projectExpanded = { ...get().projectExpanded, [path]: currentlyCollapsed };
    savePrefs({ projectExpanded });
    set({ projectExpanded });
  },

  setSettings(settings: Settings) {
    set({ settings });
  },

  /** Where quick chats live decides which threads the sidebar lists as quick chats. */
  setStorage(storage: StorageStatus) {
    storageWrites += 1;
    const quickChatDirs = [storage.quickChats.path, ...storage.earlierQuickChats.map((folder) => folder.path)];
    set((state) => ({ storage, ...(state.app ? { app: { ...state.app, quickChatDirs } } : {}) }));
  },

  /** A status read that a change overtook is dropped, so the page never steps back. A refresh
   * asked for while one is under way reads once more after it. */
  refreshStorage(): Promise<void> {
    if (storageRead) {
      storageReadAgain = true;
      return storageRead;
    }
    const writes = storageWrites;
    storageRead = client()
      .request("storage.status", {})
      .then((storage) => {
        if (storageWrites === writes) actions.setStorage(storage);
      })
      .finally(() => {
        storageRead = null;
        if (storageReadAgain) {
          storageReadAgain = false;
          void actions.refreshStorage().catch(() => undefined);
        }
      });
    return storageRead;
  },

  setFilters(patch: Partial<Filters>) {
    const previous = get().filters;
    const filters = { ...previous, ...patch };
    savePrefs({ filters }, true);
    set({ filters });
    if ((prefsLoaded || get().threadsLoaded) && (filters.showInternal !== previous.showInternal || filters.sources.join(",") !== previous.sources.join(","))) {
      void loadThreads().catch((error) => toast.error(errorMessage(error)));
    }
  },

  retargetNewDraft(from: string | null, to: string | null) {
    const source = newDraftKey(from);
    const destination = newDraftKey(to);
    const current = get().drafts;
    const draft = current[source];
    if (!draft || source === destination || sendAttempts.has(source) || get().outgoing[source] || current[destination]) return;
    if (draftStorageLocal) {
      const saved = restoreLocalDrafts()?.[destination];
      if (saved) {
        set({ drafts: { ...current, [destination]: saved } });
        return;
      }
    }
    const drafts = { ...current, [destination]: draft };
    delete drafts[source];
    set({ drafts });
    persistDrafts(destination, source);
  },

  updateDraft(key: string, update: (draft: Draft) => Draft) {
    const drafts = { ...get().drafts };
    const previous = drafts[key] ?? emptyDraft;
    const draft = update(previous);
    const changed = draft.text !== previous.text || draft.attachments !== previous.attachments || draft.mentioned !== previous.mentioned || draft.files !== previous.files;
    if (changed && !isSending(get(), key)) sendAttempts.delete(key);
    if (draft.text || draft.attachments.length || draft.mentioned.length || draft.files.length) drafts[key] = draft;
    else delete drafts[key];
    if (draft.attachments.length && get().draftNotices[key] === "imagesLost") setDraftNotice(key, null);
    if (changed && get().unconfirmedDrafts[key]) {
      const unconfirmedDrafts = { ...get().unconfirmedDrafts };
      delete unconfirmedDrafts[key];
      set({ drafts, unconfirmedDrafts });
    } else {
      set({ drafts });
    }
    persistDrafts(key);
  },

  /** Puts a sent message back in the composer, above whatever is already there. Returns false when
   * part of it has no data left to restore. */
  restoreDraft(key: string, content: ContentBlock[]): boolean {
    const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    const fileBlocks = content.flatMap((block) => (block.type === "file" ? [block.path] : []));
    const mentioned = fileBlocks.filter((path) => text.includes(`@${path}`));
    const files = fileBlocks.filter((path) => !text.includes(`@${path}`));
    const images = content.filter((block) => block.type === "image");
    const attachments = images.flatMap(({ mimeType, data }) => {
      if (!data) return [];
      const blob = new Blob([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], { type: mimeType });
      return [{ id: nextAttachmentId(), mimeType, size: blob.size, blob, url: URL.createObjectURL(blob) }];
    });
    actions.updateDraft(key, (current) => {
      const joined = joinDrafts<DraftAttachment>({ text, mentioned, files, attachments }, current);
      return { ...joined, files: joined.files ?? [] };
    });
    actions.uploadAttachments(attachments);
    return attachments.length === images.length;
  },

  /** Resolves to the core's id for an attached image, uploading it first when that has not happened. */
  uploadAttachment(attachment: DraftAttachment): Promise<string> {
    const running = uploads.get(attachment.id);
    if (running) return running;
    if (attachment.ref) return Promise.resolve(attachment.ref);
    const upload = addAttachment(attachment.blob!)
      .then(({ id, mimeType, sizeBytes }) => {
        if (!patchAttachment(attachment.id, { ref: id, mimeType, size: sizeBytes })) void removeAttachment(id).catch(() => undefined);
        return id;
      })
      .finally(() => uploads.delete(attachment.id));
    uploads.set(attachment.id, upload);
    return upload;
  },

  /** Uploads images as soon as they are attached. A lost connection is tried again on sending. */
  uploadAttachments(attachments: DraftAttachment[]) {
    for (const attachment of attachments) {
      if (attachment.ref) continue;
      void actions.uploadAttachment(attachment).catch((error) => {
        if (!isFinalRejection(error)) return;
        dropAttachment(attachment.id);
        toast.error(attachmentErrorMessage(error));
      });
    }
  },

  /** Reads a restored image back for its preview, or says so when the core no longer has it. */
  async loadAttachment({ id, ref, url }: DraftAttachment) {
    if (!ref || url || previews.has(id)) return;
    previews.add(id);
    try {
      const loaded = URL.createObjectURL(await readAttachment(ref));
      if (!patchAttachment(id, { url: loaded })) URL.revokeObjectURL(loaded);
    } catch (error) {
      if (!(error instanceof AttachmentError) || error.reason !== "gone") return;
      const key = dropAttachment(id);
      if (key) setDraftNotice(key, "imagesLost");
    } finally {
      previews.delete(id);
    }
  },

  dismissDraftNotice(key: string) {
    setDraftNotice(key, null);
  },

  dismissUnconfirmedDraft(key: string) {
    if (!get().unconfirmedDrafts[key]) return;
    const unconfirmedDrafts = { ...get().unconfirmedDrafts };
    delete unconfirmedDrafts[key];
    set({ unconfirmedDrafts });
  },

  confirmVerbatimResend(key: string) {
    sendAttempts.delete(key);
    persistDrafts(key);
    if (get().unconfirmedDrafts[key]) {
      const unconfirmedDrafts = { ...get().unconfirmedDrafts };
      delete unconfirmedDrafts[key];
      set({ unconfirmedDrafts });
    }
  },

  async refreshVoice() {
    try {
      const voice = await client().request("voice.status", {});
      set({ voice });
      return voice;
    } catch {
      return null;
    }
  },

  /** Downloads a local voice model (the active one when `modelId` is omitted). A model
   * downloaded on purpose becomes the active one. */
  async installVoice(modelId?: string): Promise<boolean> {
    set({ voiceProgress: { stage: "downloading_runtime", downloadedBytes: 0, totalBytes: 1, done: false, error: null } });
    try {
      const voice = await client().request("voice.install", modelId ? { modelId } : {});
      set({ voice, voiceProgress: null });
      if (modelId && modelId !== "cleanup-qwen3-4b" && voice.activeModelId !== modelId) {
        await actions.useVoiceModel(modelId);
      }
      return true;
    } catch (error) {
      set({ voiceProgress: null });
      toast.error(errorMessage(error));
      void actions.refreshVoice();
      return false;
    }
  },

  async uninstallVoice(modelId?: string) {
    try {
      const voice = await client().request("voice.uninstall", modelId ? { modelId } : {});
      set({ voice, voiceProgress: null });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  },

  async useVoiceModel(modelId: string): Promise<VoiceStatus | null> {
    try {
      const settings = await client().request("settings.update", { patch: { voice: { modelId } } as never });
      set({ settings });
      return await actions.refreshVoice();
    } catch (error) {
      toast.error(errorMessage(error));
      return null;
    }
  },

  async checkUpdate(silent = false): Promise<UpdateCheckResult | null> {
    if (get().updateChecking) return get().updateCheck;
    set({ updateChecking: true });
    try {
      const updateCheck = await client().request("app.checkUpdate", {});
      set({ updateCheck, updateChecking: false });
      return updateCheck;
    } catch (error) {
      set({ updateChecking: false });
      if (!silent) toast.error(errorMessage(error));
      return null;
    }
  },

  dismissUpdateConfirm() {
    set({ updateConfirm: null });
  },

  async installUpdate(force = false) {
    if (get().updateInstalling) return;
    set({ updateInstalling: true, updateProgress: null, updateConfirm: null });
    try {
      const result = await client().request("app.installUpdate", force ? { force } : {});
      if (!result.restarting) {
        set({ updateInstalling: false });
      }
    } catch (error) {
      if (!force && error instanceof RpcFailure && error.code === "background_work") {
        set({ updateInstalling: false, updateConfirm: error.message });
      } else {
        set({ updateInstalling: false });
        toast.error(errorMessage(error));
      }
    }
  },
};

/** Keys of the projects the user hid. Hiding covers threads whose folder is the project itself,
 * not projects in its subfolders; the core's search applies the same rule. */
export function hiddenProjectKeys(projects: readonly Pick<Project, "path" | "hidden">[]) {
  return new Set(projects.filter((project) => project.hidden).map((project) => normalizePathKey(project.path)));
}

/** Threads that live in a project the user hid stay out of lists and search unless shown. */
export function useHiddenFilter() {
  const projects = useStore((s) => s.projects);
  const showHidden = useStore((s) => s.filters.showHidden);
  const hidden = hiddenProjectKeys(projects);
  return (thread: ThreadSummary) => showHidden || !hidden.has(normalizePathKey(thread.cwd));
}

export function useCanManageHost() {
  return useStore((s) => !!s.app);
}

/** The desktop's own window, not a paired phone: only it may open folders, editors and terminals. */
export function useIsLocalDesktop() {
  return useStore((s) => s.app !== null && !s.app.remoteClient);
}
