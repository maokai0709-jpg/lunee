import { create } from "zustand";
import { addTabToGroupMap, closeTabInGroupsMap, removeThreadFromGroupsMap, replaceTabInGroupsMap, sanitizeTabGroups, setGroupActiveTab, type TabGroupsMap } from "./tabGroups";
import type { TeamMember, ThreadSource } from "~/api/types";
import { setDesktopZoom } from "~/lib/desktopChrome";
import { cssFontFamilies, DEFAULT_MONO_FONT_STACK, DEFAULT_SANS_FONT_STACK } from "~/lib/fonts";
import { MAX_MEMBERS, MIN_MEMBERS } from "~/lib/team";
import {
  type CustomTheme,
  type ThemeMode,
  type ThemePaletteTokens,
  DEFAULT_THEME_ID,
  findBuiltInTheme,
  resolveTheme,
  sanitizeCustomTheme,
  themeMode,
  themeTokens,
  writeTokens,
} from "~/styles/themes";

export type ThemePref = "light" | "dark" | "system";
export const LOCALES = ["en", "zh", "zh-Hant", "ja", "ko", "es", "de", "fr"] as const;
export type Locale = (typeof LOCALES)[number];
export type LanguagePref = "system" | Locale;
export const LOCALE_LABELS: Record<Locale, string> = {
  en: "English",
  zh: "简体中文",
  "zh-Hant": "繁體中文",
  ja: "日本語",
  ko: "한국어",
  es: "Español",
  de: "Deutsch",
  fr: "Français",
};

const ZH_HANT_SUBTAGS = new Set(["hant", "tw", "hk", "mo"]);
const ZH_HANS_SUBTAGS = new Set(["hans", "cn", "sg"]);

export function normalizeLocale(value: unknown): Locale | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().split(/[.@]/, 1)[0]?.toLowerCase().replace(/_/g, "-");
  if (!cleaned) return null;
  const parts = cleaned.split("-").filter(Boolean);
  const base = parts[0];
  if (!base) return null;
  if (base === "zh") {
    for (const sub of parts.slice(1)) {
      if (sub.length === 1) break;
      if (ZH_HANT_SUBTAGS.has(sub)) return "zh-Hant";
      if (ZH_HANS_SUBTAGS.has(sub)) return "zh";
    }
    return "zh";
  }
  if (base === "en" || base === "ja" || base === "ko" || base === "es" || base === "de" || base === "fr") {
    return base;
  }
  return null;
}

export function normalizeLanguagePref(value: unknown): LanguagePref | null {
  if (typeof value !== "string") return null;
  if (value.trim().toLowerCase() === "system") return "system";
  return normalizeLocale(value);
}

export function htmlLangTag(lang: Locale): string {
  return lang === "zh" ? "zh-CN" : lang;
}
export type SidebarScope = "all" | "lunee";
export type SidebarOrder = "projects" | "quickChats";
export type FontStyle = "sans" | "serif" | "mono";
export type FontScale = "compact" | "default" | "large" | "xlarge";
export type ChatWidth = "standard" | "wide" | "full";
export type BypassMemoryScope = "project" | "global";
export type UsageDisplay = "remaining" | "used";

export interface Filters {
  agentIds: string[];
  sources: ThreadSource[];
  showArchived: boolean;
  showHidden: boolean;
  showInternal: boolean;
}

export const THREAD_SOURCES = ["lunee", "desktop", "cli", "exec", "ide", "cloud", "unknown"] as const satisfies readonly ThreadSource[];

export function sanitizeFilters(value: unknown): Filters {
  const filters = value && typeof value === "object" ? (value as Partial<Record<keyof Filters, unknown>>) : {};
  const sources = Array.isArray(filters.sources) ? filters.sources : [];
  return {
    agentIds: Array.isArray(filters.agentIds)
      ? [...new Set(filters.agentIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0))]
      : [],
    sources: THREAD_SOURCES.filter((source) => sources.includes(source)),
    showArchived: filters.showArchived === true,
    showHidden: filters.showHidden === true,
    showInternal: filters.showInternal === true,
  };
}

export interface SessionPreset {
  id: string;
  name: string;
  agentId: string;
  model?: string;
  options?: Record<string, string>;
}

/** Members of a multi-agent session the user saved under a name. */
export interface TeamPreset {
  id: string;
  name: string;
  members: Pick<TeamMember, "role" | "duty" | "agentId" | "options" | "readOnly">[];
  askEach: boolean;
}

export interface AgentOptionMemory {
  model?: string;
  options?: Record<string, string>;
  byModel?: Record<string, Record<string, string>>;
  danger?: Record<string, string>;
  dangerByProject?: Record<string, Record<string, string>>;
}

/** Everything the UI remembers per device. The core stores it (`prefs.get` / `prefs.set`) so it
 * survives web views without persistent storage; localStorage is only a cache for a fast start. */
export interface PrefsData {
  theme?: ThemePref;
  language?: LanguagePref;
  /** Explicit expand (true) or collapse (false) per project path; missing means the sidebar decides. */
  projectExpanded?: Record<string, boolean>;
  filters?: Filters;
  /** Projects active within this many days stay in the main list; 0 keeps all of them. */
  sidebarActivityDays?: number;
  sidebarCollapsed?: boolean;
  sidebarProjectsCollapsed?: boolean;
  sidebarQuickCollapsed?: boolean;
  contextWindowByAgent?: Record<string, number>;
  contextWindowByThread?: Record<string, number>;
  /** `lunee` limits the sidebar to threads started in Lunee; search still covers everything. */
  sidebarScope?: SidebarScope;
  /** Which of Projects and Quick chats comes first in the sidebar. */
  sidebarOrder?: SidebarOrder;
  /** Explicit open (true) or closed (false) state of sidebar groups (older, missing, automated runs). */
  sidebarGroupsOpen?: Record<string, boolean>;
  /** Manual order of sidebar project folders (normalized paths); folders not listed yet go last. */
  sidebarProjectOrder?: string[];
  sidebarWidth?: number;
  drawerWidth?: number;
  uiZoom?: number;
  hideDisabledAgentHistory?: boolean;
  lastAgent?: string;
  lastProject?: string;
  themeId?: string;
  customThemes?: CustomTheme[];
  fontStyle?: FontStyle;
  fontScale?: FontScale;
  chatFontSize?: number | null;
  fontSans?: string;
  fontMono?: string;
  codeWrap?: boolean;
  chatWidth?: ChatWidth;
  paperGrain?: boolean;
  glassStrength?: GlassStrength;
  /** Completed background threads awaiting inspection, persisted per device. */
  unreadCompleted?: Record<string, boolean>;
  /** Opaque background of the active palette; the desktop shell paints its window with it. */
  themeBg?: string;
  /** Where dangerous/bypass permission modes are remembered: per project (default) or globally per agent. */
  bypassMemoryScope?: BypassMemoryScope;
  /** Show the agent's rate-limit windows in the composer footer. */
  composerShowLimits?: boolean;
  /** Show the context-window ring in the composer footer. */
  composerShowContext?: boolean;
  /** Whether rate limits read as percent remaining (default) or percent used. */
  usageDisplay?: UsageDisplay;
  /** Remembered non-default options per agent id. */
  agentOptions?: Record<string, AgentOptionMemory>;
  /** Shortcut overrides by command id; an empty string turns that shortcut off. */
  keybindings?: Record<string, string>;
  sendKey?: SendKeyPref;
  /** Recently opened HTTPS Lunee host origins from the desktop app. */
  recentHosts?: string[];
  /** Optional display names for hosts in recentHosts, keyed by normalized origin. */
  hostNames?: Record<string, string>;
  /** Lightweight session launch presets (no system prompts, MCP, or tool lists). */
  sessionPresets?: SessionPreset[];
  teamPresets?: TeamPreset[];
  /** Per-sidebar-item tab groups (root thread ID -> ordered tabs & active tab). */
  tabGroups?: TabGroupsMap;
}

/** How Enter behaves in the composer. Shift+Enter always starts a new line. */
export type SendKeyPref = "enter" | "mod-enter-multiline" | "mod-enter";
const SEND_KEY_PREFS: readonly SendKeyPref[] = ["enter", "mod-enter-multiline", "mod-enter"];

function keybindings(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length <= 64),
  );
}

const CACHE_KEY = "lunee:prefs";
const PENDING_KEY = "lunee:prefs:pending";
const RETRY_MS = 2000;
const query = new URLSearchParams(location.search);

function readStorage(key: string): PrefsData {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as PrefsData) : {};
  } catch {
    return {};
  }
}

let data: PrefsData = readStorage(CACHE_KEY);
let pushRemote: ((prefs: PrefsData) => Promise<unknown>) | null = null;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let pending: PrefsData = readStorage(PENDING_KEY);
let sending: PrefsData | null = null;

function writeCache() {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(data));
  } catch {
    // No persistent storage in this web view; the core keeps the preferences.
  }
}

function writePending() {
  try {
    if (Object.keys(pending).length === 0) localStorage.removeItem(PENDING_KEY);
    else localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  } catch {
    // No persistent storage in this web view.
  }
}

export function getPrefs(): PrefsData {
  return data;
}

export function savePrefs(patch: Partial<PrefsData>, immediate = false) {
  data = { ...data, ...patch };
  pending = { ...pending, ...patch };
  writeCache();
  writePending();
  // Subscribers (the sidebar's manual project order, filters, ...) read the derived store, so it
  // must follow every save; otherwise a change only showed up after the next reload.
  usePrefs.setState(derived(data));
  if (immediate) {
    flushPrefs();
    return;
  }
  if (!pushRemote) return;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(flushPrefs, 300);
}

export function flushPrefs() {
  if (pushTimer) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (!pushRemote || sending !== null || Object.keys(pending).length === 0) return;
  const snapshot = data;
  const payload = Object.prototype.hasOwnProperty.call(pending, "tabGroups")
    ? snapshot
    : (({ tabGroups: _omitted, ...rest }) => rest)(snapshot);
  sending = snapshot;
  void pushRemote(payload).then(
    () => {
      if (sending === snapshot) sending = null;
      if (data === snapshot) {
        pending = {};
        writePending();
      } else if (Object.keys(pending).length > 0) {
        // Newer changes arrived while this write was in flight; send them immediately.
        flushPrefs();
      }
    },
    (error) => {
      if (sending === snapshot) sending = null;
      console.warn("Failed to persist preferences to host:", error);
      if (pushRemote && Object.keys(pending).length > 0 && !retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          flushPrefs();
        }, RETRY_MS);
      }
    },
  );
}

/** Called once the connection is up. Stored preferences win except for unsent local edits; if the
 * core has none yet, the local cache is uploaded so nothing the user chose is lost. */
export function connectPrefs(remote: PrefsData | null, push: (prefs: PrefsData) => Promise<unknown>) {
  pushRemote = push;
  if (remote && Object.keys(remote).length > 0) {
    data = { ...data, ...remote, ...pending };
  } else {
    pending = { ...data, ...pending };
  }
  if (data.filters !== undefined) data = { ...data, filters: sanitizeFilters(data.filters) };
  if (data.tabGroups !== undefined) data = { ...data, tabGroups: sanitizeTabGroups(data.tabGroups) };
  writeCache();
  writePending();
  usePrefs.setState(derived(data));
  applyTheme();
  applyLanguage();
  flushPrefs();
  return data;
}

window.addEventListener("beforeunload", flushPrefs);
window.addEventListener("pagehide", flushPrefs);

const THEMES = ["light", "dark", "system"] as const;
const FONT_STYLES = ["sans", "serif", "mono"] as const;
export type GlassStrength = "clear" | "balanced" | "solid";
const GLASS_STRENGTHS = ["clear", "balanced", "solid"] as const;
const FONT_SCALES = ["compact", "default", "large", "xlarge"] as const;
const CHAT_WIDTHS = ["standard", "wide", "full"] as const;

export const FONT_SCALE_PX: Record<FontScale, number> = {
  compact: 13,
  default: 15,
  large: 15.5,
  xlarge: 17,
};
export const MIN_CHAT_FONT_SIZE = 11;
export const MAX_CHAT_FONT_SIZE = 24;

export function clampChatFontSize(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(Math.min(MAX_CHAT_FONT_SIZE, Math.max(MIN_CHAT_FONT_SIZE, value)) * 10) / 10;
}

export function fontScaleForSize(px: number): FontScale | null {
  for (const scale of FONT_SCALES) {
    if (Math.abs(FONT_SCALE_PX[scale] - px) < 0.05) return scale;
  }
  return null;
}

function pick<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T, override: string | null): T {
  const chosen = override ?? value;
  return allowed.includes(chosen as T) ? (chosen as T) : fallback;
}

export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 420;
export const SIDEBAR_DEFAULT = 256;

export function clampSidebarWidth(width: number) {
  return Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, width)));
}

export const ZOOM_MIN = 0.8;
export const ZOOM_MAX = 1.5;

export function clampUiZoom(zoom: number) {
  if (!Number.isFinite(zoom)) return 1;
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom)) * 100) / 100;
}

export const DRAWER_MIN = 340;
export const DRAWER_MAX = 960;

export function clampDrawerWidth(width: number) {
  return Math.round(Math.min(DRAWER_MAX, Math.max(DRAWER_MIN, width)));
}

function sanitizeUnreadCompleted(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, boolean> = {};
  for (const [key, flag] of Object.entries(value as Record<string, unknown>)) {
    if (flag === true && key.length > 0) out[key] = true;
  }
  return out;
}

function activityDays(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 14;
}

const MAX_SESSION_PRESETS = 20;

function sanitizeSessionPresets(value: unknown): SessionPreset[] {
  if (!Array.isArray(value)) return [];
  const out: SessionPreset[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim().slice(0, 64) : "";
    const name = typeof item.name === "string" ? item.name.trim().slice(0, 48) : "";
    const agentId = typeof item.agentId === "string" ? item.agentId.trim().slice(0, 64) : "";
    if (!id || !name || !agentId || seen.has(id)) continue;
    seen.add(id);
    const model = typeof item.model === "string" && item.model.trim() ? item.model.trim().slice(0, 128) : undefined;
    const options: Record<string, string> = {};
    if (item.options && typeof item.options === "object" && !Array.isArray(item.options)) {
      for (const [k, v] of Object.entries(item.options)) {
        if (typeof k === "string" && typeof v === "string" && k.length <= 64 && v.length <= 128) {
          options[k] = v;
        }
      }
    }
    out.push({
      id,
      name,
      agentId,
      ...(model ? { model } : {}),
      ...(Object.keys(options).length > 0 ? { options } : {}),
    });
    if (out.length >= MAX_SESSION_PRESETS) break;
  }
  return out;
}

function sanitizeTeamPresets(value: unknown): TeamPreset[] {
  if (!Array.isArray(value)) return [];
  const out: TeamPreset[] = [];
  for (const raw of value) {
    const item = raw as Partial<TeamPreset> | null;
    if (typeof item?.id !== "string" || typeof item.name !== "string" || !Array.isArray(item.members)) continue;
    const name = item.name.trim().slice(0, 48);
    const members = item.members
      .filter((member) => typeof member?.role === "string" && typeof member.agentId === "string")
      .slice(0, MAX_MEMBERS)
      .map((member) => ({
        role: member.role,
        duty: typeof member.duty === "string" ? member.duty : "",
        agentId: member.agentId,
        options: Object.fromEntries(Object.entries(member.options ?? {}).filter((entry) => typeof entry[1] === "string")),
        readOnly: member.readOnly === true,
      }));
    if (!name || members.length < MIN_MEMBERS || out.some((preset) => preset.id === item.id)) continue;
    out.push({ id: item.id, name, members, askEach: item.askEach === true });
    if (out.length >= MAX_SESSION_PRESETS) break;
  }
  return out;
}

function sanitizeRecentHosts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    try {
      const url = new URL(entry);
      if (url.protocol !== "https:" || url.username || url.password || url.href !== `${url.origin}/`) continue;
      if (seen.has(url.origin)) continue;
      seen.add(url.origin);
      out.push(url.origin);
      if (out.length >= 8) break;
    } catch {
      // Ignore malformed stored origins.
    }
  }
  return out;
}

function sanitizeHostNames(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [origin, name] of Object.entries(value)) {
    if (typeof name !== "string") continue;
    const cleaned = name.trim().slice(0, 60);
    if (!cleaned) continue;
    try {
      const url = new URL(origin);
      if (url.protocol !== "https:" || url.username || url.password || url.href !== `${url.origin}/`) continue;
      out[url.origin] = cleaned;
    } catch {
      // Ignore malformed stored origins.
    }
  }
  return out;
}

function customThemes(value: unknown): CustomTheme[] {
  if (!Array.isArray(value)) return [];
  return value.map(sanitizeCustomTheme).filter((theme): theme is CustomTheme => theme !== null);
}

interface UiPrefs {
  theme: ThemePref;
  language: LanguagePref;
  sidebarActivityDays: number;
  hideDisabledAgentHistory: boolean;
  sidebarCollapsed: boolean;
  sidebarProjectsCollapsed: boolean;
  sidebarQuickCollapsed: boolean;
  contextWindowByAgent: Record<string, number>;
  contextWindowByThread: Record<string, number>;
  sidebarScope: SidebarScope;
  sidebarOrder: SidebarOrder;
  sidebarGroupsOpen: Record<string, boolean>;
  sidebarProjectOrder: string[];
  sidebarWidth: number;
  drawerWidth: number;
  uiZoom: number;
  themeId: string;
  customThemes: CustomTheme[];
  fontStyle: FontStyle;
  fontScale: FontScale;
  chatFontSize: number;
  fontSans: string;
  fontMono: string;
  codeWrap: boolean;
  chatWidth: ChatWidth;
  paperGrain: boolean;
  glassStrength: GlassStrength;
  bypassMemoryScope: BypassMemoryScope;
  composerShowLimits: boolean;
  composerShowContext: boolean;
  usageDisplay: UsageDisplay;
  keybindings: Record<string, string>;
  sendKey: SendKeyPref;
  recentHosts: string[];
  hostNames: Record<string, string>;
  sessionPresets: SessionPreset[];
  teamPresets: TeamPreset[];
  tabGroups: TabGroupsMap;
  systemDark: boolean;
}

const media = matchMedia("(prefers-color-scheme: dark)");

/** `?palette=<theme id>` previews a theme for one session (screenshots); other values are ignored. */
function paletteOverride(prefs: PrefsData): string | null {
  const id = query.get("palette");
  if (!id) return null;
  return findBuiltInTheme(id) || prefs.customThemes?.some((theme) => theme?.id === id) ? id : null;
}

function derived(prefs: PrefsData): UiPrefs {
  return {
    theme: pick(prefs.theme, THEMES, "system", query.get("theme")),
    language: normalizeLanguagePref(query.get("lang")) ?? normalizeLanguagePref(prefs.language) ?? "system",
    sidebarActivityDays: activityDays(prefs.sidebarActivityDays),
    hideDisabledAgentHistory: prefs.hideDisabledAgentHistory ?? false,
    sidebarCollapsed: prefs.sidebarCollapsed ?? false,
    sidebarProjectsCollapsed: prefs.sidebarProjectsCollapsed === true,
    sidebarQuickCollapsed: prefs.sidebarQuickCollapsed === true,
    contextWindowByAgent: prefs.contextWindowByAgent ?? {},
    contextWindowByThread: prefs.contextWindowByThread ?? {},
    sidebarScope: prefs.sidebarScope === "lunee" ? "lunee" : "all",
    sidebarOrder: prefs.sidebarOrder === "quickChats" ? "quickChats" : "projects",
    sidebarGroupsOpen: prefs.sidebarGroupsOpen && typeof prefs.sidebarGroupsOpen === "object" ? prefs.sidebarGroupsOpen : {},
    sidebarProjectOrder: Array.isArray(prefs.sidebarProjectOrder) ? prefs.sidebarProjectOrder.filter((key): key is string => typeof key === "string") : [],
    sidebarWidth: clampSidebarWidth(typeof prefs.sidebarWidth === "number" ? prefs.sidebarWidth : SIDEBAR_DEFAULT),
    drawerWidth: clampDrawerWidth(typeof prefs.drawerWidth === "number" ? prefs.drawerWidth : 480),
    uiZoom: clampUiZoom(typeof prefs.uiZoom === "number" ? prefs.uiZoom : 1),
    themeId: paletteOverride(prefs) ?? (typeof prefs.themeId === "string" && prefs.themeId ? prefs.themeId : DEFAULT_THEME_ID),
    customThemes: customThemes(prefs.customThemes),
    fontStyle: pick(prefs.fontStyle, FONT_STYLES, "sans", null),
    fontScale: pick(prefs.fontScale, FONT_SCALES, "default", null),
    chatFontSize: clampChatFontSize(prefs.chatFontSize) ?? FONT_SCALE_PX[pick(prefs.fontScale, FONT_SCALES, "default", null)],
    fontSans: typeof prefs.fontSans === "string" ? prefs.fontSans.slice(0, 200) : "",
    fontMono: typeof prefs.fontMono === "string" ? prefs.fontMono.slice(0, 200) : "",
    codeWrap: prefs.codeWrap !== false,
    chatWidth: pick(prefs.chatWidth, CHAT_WIDTHS, "standard", null),
    paperGrain: prefs.paperGrain === true,
    glassStrength: pick(prefs.glassStrength, GLASS_STRENGTHS, "balanced", null),
    bypassMemoryScope: prefs.bypassMemoryScope === "global" ? "global" : "project",
    composerShowLimits: prefs.composerShowLimits !== false,
    composerShowContext: prefs.composerShowContext !== false,
    usageDisplay: prefs.usageDisplay === "used" ? "used" : "remaining",
    keybindings: keybindings(prefs.keybindings),
    sendKey: pick(prefs.sendKey, SEND_KEY_PREFS, "enter", null),
    recentHosts: sanitizeRecentHosts(prefs.recentHosts),
    hostNames: sanitizeHostNames(prefs.hostNames),
    sessionPresets: sanitizeSessionPresets(prefs.sessionPresets),
    teamPresets: sanitizeTeamPresets(prefs.teamPresets),
    tabGroups: sanitizeTabGroups(prefs.tabGroups),
    systemDark: media.matches,
  };
}

export const usePrefs = create<UiPrefs>(() => derived(data));

const CHAT_MAX_WIDTHS: Record<ChatWidth, string> = { standard: "51.25rem", wide: "75rem", full: "100%" };
const BOOT_BG_KEY = "lunee:boot-bg";
const BOOT_MODE_KEY = "lunee:boot-mode";

let preview: { mode: ThemeMode; tokens: ThemePaletteTokens } | null = null;

export function preferredMode(theme: ThemePref, systemDark: boolean): ThemeMode {
  return theme === "dark" || (theme === "system" && systemDark) ? "dark" : "light";
}

/** The mode and palette the saved preferences select (ignoring any editor preview). */
function savedPalette() {
  const state = usePrefs.getState();
  const resolved = resolveTheme(state.themeId, state.customThemes);
  const preferred = preferredMode(state.theme, state.systemDark);
  const mode = themeMode(resolved, preferred);
  return {
    mode,
    tokens: themeTokens(resolved, mode),
    wallpaper: resolved.kind === "builtin" ? resolved.theme.wallpaper : undefined,
    forced: resolved.kind === "custom" && resolved.theme.appearance !== "both",
    isDefault: resolved.kind === "builtin" && resolved.theme.id === DEFAULT_THEME_ID,
  };
}

export function applyTheme() {
  const state = usePrefs.getState();
  const saved = savedPalette();
  const { mode, tokens } = preview ?? saved;
  const root = document.documentElement;
  const dark = mode === "dark";
  const switching = root.classList.contains("dark") !== dark;
  if (switching) {
    root.classList.add("no-transitions");
    root.classList.toggle("dark", dark);
  }
  writeTokens(root, tokens);
  const wallpaper = !preview ? saved.wallpaper : undefined;
  if (wallpaper) {
    root.dataset.wallpaper = "true";
    root.style.setProperty("--app-wallpaper", `url("${wallpaper}")`);
  } else {
    delete root.dataset.wallpaper;
    root.style.removeProperty("--app-wallpaper");
  }
  root.style.backgroundColor = "";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", tokens.bgHex);
  root.dataset.fontStyle = state.fontStyle;
  root.dataset.fontScale = state.fontScale;
  if (state.codeWrap) root.dataset.codeWrap = "true";
  else delete root.dataset.codeWrap;
  const sansList = cssFontFamilies(state.fontSans);
  if (sansList) root.style.setProperty("--font-sans", `${sansList}, ${DEFAULT_SANS_FONT_STACK}`);
  else root.style.removeProperty("--font-sans");
  const monoList = cssFontFamilies(state.fontMono);
  if (monoList) root.style.setProperty("--font-mono", `${monoList}, ${DEFAULT_MONO_FONT_STACK}`);
  else root.style.removeProperty("--font-mono");
  root.style.setProperty("--chat-font-family", "var(--font-sans)");
  root.style.setProperty("--chat-font-size", `${state.chatFontSize / 16}rem`);
  root.style.setProperty("--chat-content-max-width", CHAT_MAX_WIDTHS[state.chatWidth]);
  root.style.setProperty("--sidebar-width", `${state.sidebarWidth}px`);
  void setDesktopZoom(state.uiZoom);
  if (state.paperGrain) root.dataset.paperGrain = "true";
  else delete root.dataset.paperGrain;
  root.dataset.glassStrength = state.glassStrength;
  if (switching) requestAnimationFrame(() => root.classList.remove("no-transitions"));
  if (paletteOverride(data) !== null) return;
  const bgHex = saved.tokens.bgHex;
  try {
    localStorage.setItem(BOOT_BG_KEY, bgHex);
    localStorage.setItem(BOOT_MODE_KEY, saved.forced ? `forced-${saved.mode}` : saved.mode);
  } catch {
    // No persistent storage; the boot script falls back to the default background.
  }
  if (data.themeBg !== bgHex) savePrefs({ themeBg: bgHex });
}

/** Shows a palette on the live app without saving it, until `clearThemePreview`. */
export function previewThemeTokens(mode: ThemeMode, tokens: ThemePaletteTokens) {
  preview = { mode, tokens };
  applyTheme();
}

export function clearThemePreview() {
  if (!preview) return;
  preview = null;
  applyTheme();
}

media.addEventListener("change", () => {
  usePrefs.setState({ systemDark: media.matches });
  applyTheme();
});

export function setTheme(theme: ThemePref) {
  savePrefs({ theme }, true);
  usePrefs.setState({ theme });
  applyTheme();
}

export function setThemeId(themeId: string) {
  savePrefs({ themeId }, true);
  usePrefs.setState({ themeId });
  applyTheme();
}

export function saveCustomTheme(theme: CustomTheme) {
  const current = usePrefs.getState().customThemes;
  const customThemes = current.some((entry) => entry.id === theme.id) ? current.map((entry) => (entry.id === theme.id ? theme : entry)) : [...current, theme];
  savePrefs({ customThemes });
  usePrefs.setState({ customThemes });
  applyTheme();
}

export function deleteCustomTheme(id: string) {
  const state = usePrefs.getState();
  const customThemes = state.customThemes.filter((entry) => entry.id !== id);
  const themeId = state.themeId === id ? DEFAULT_THEME_ID : state.themeId;
  savePrefs(themeId === state.themeId ? { customThemes } : { customThemes, themeId });
  usePrefs.setState({ customThemes, themeId });
  applyTheme();
}

export function setFontStyle(fontStyle: FontStyle) {
  savePrefs({ fontStyle }, true);
  usePrefs.setState({ fontStyle });
  applyTheme();
}

export function setFontScale(fontScale: FontScale) {
  const chatFontSize = FONT_SCALE_PX[fontScale];
  savePrefs({ fontScale, chatFontSize: null }, true);
  usePrefs.setState({ fontScale, chatFontSize });
  applyTheme();
}

export function setChatFontSize(value: number) {
  const chatFontSize = clampChatFontSize(value);
  if (chatFontSize === null) return;
  const matchedScale = fontScaleForSize(chatFontSize);
  if (matchedScale) {
    savePrefs({ fontScale: matchedScale, chatFontSize: null }, true);
    usePrefs.setState({ fontScale: matchedScale, chatFontSize });
  } else {
    savePrefs({ chatFontSize }, true);
    usePrefs.setState({ chatFontSize });
  }
  applyTheme();
}

export function setFontSans(fontSans: string) {
  const cleaned = fontSans.trim().slice(0, 200);
  savePrefs({ fontSans: cleaned });
  usePrefs.setState({ fontSans: cleaned });
  applyTheme();
}

export function setFontMono(fontMono: string) {
  const cleaned = fontMono.trim().slice(0, 200);
  savePrefs({ fontMono: cleaned });
  usePrefs.setState({ fontMono: cleaned });
  applyTheme();
}

export function setCodeWrap(codeWrap: boolean) {
  savePrefs({ codeWrap });
  usePrefs.setState({ codeWrap });
  applyTheme();
}

export function setSendKey(sendKey: SendKeyPref) {
  savePrefs({ sendKey });
  usePrefs.setState({ sendKey });
}

/** `null` goes back to the default shortcut; an empty string turns it off. */
export function setKeybinding(id: string, shortcut: string | null) {
  const next = { ...usePrefs.getState().keybindings };
  if (shortcut === null) delete next[id];
  else next[id] = shortcut;
  savePrefs({ keybindings: next });
  usePrefs.setState({ keybindings: next });
}

export function resetKeybindings() {
  savePrefs({ keybindings: {} });
  usePrefs.setState({ keybindings: {} });
}

export function setSidebarWidth(width: number) {
  const sidebarWidth = clampSidebarWidth(width);
  savePrefs({ sidebarWidth });
  usePrefs.setState({ sidebarWidth });
  if (typeof document !== "undefined") {
    document.documentElement.style.setProperty("--sidebar-width", `${sidebarWidth}px`);
  }
}

export function setUiZoom(zoom: number) {
  const uiZoom = clampUiZoom(zoom);
  savePrefs({ uiZoom });
  usePrefs.setState({ uiZoom });
  void setDesktopZoom(uiZoom);
}

export function getStoredUnreadCompleted(): Record<string, boolean> {
  return sanitizeUnreadCompleted(data.unreadCompleted);
}

export function saveUnreadCompleted(unreadCompleted: Record<string, boolean>) {
  savePrefs({ unreadCompleted: sanitizeUnreadCompleted(unreadCompleted) });
}

export function setChatWidth(chatWidth: ChatWidth) {
  savePrefs({ chatWidth });
  usePrefs.setState({ chatWidth });
  applyTheme();
}

export function setPaperGrain(paperGrain: boolean) {
  savePrefs({ paperGrain }, true);
  usePrefs.setState({ paperGrain });
  applyTheme();
}

export function setGlassStrength(glassStrength: GlassStrength) {
  savePrefs({ glassStrength }, true);
  usePrefs.setState({ glassStrength });
  applyTheme();
}

export function applyLanguage() {
  if (typeof document === "undefined") return;
  document.documentElement.lang = htmlLangTag(resolvedLanguage(usePrefs.getState().language));
}

export function setLanguage(language: LanguagePref) {
  const normalized = normalizeLanguagePref(language) ?? "system";
  savePrefs({ language: normalized });
  usePrefs.setState({ language: normalized });
  applyLanguage();
}

export function resolvedLanguage(pref: LanguagePref): Locale {
  if (typeof pref === "string" && pref !== "system") return normalizeLocale(pref) ?? "en";
  const candidates =
    typeof navigator !== "undefined"
      ? (navigator.languages && navigator.languages.length > 0 ? navigator.languages : [navigator.language])
      : [];
  for (const tag of candidates) {
    const matched = normalizeLocale(tag);
    if (matched) return matched;
  }
  return "en";
}

export function setSidebarActivityDays(days: number) {
  const sidebarActivityDays = activityDays(days);
  savePrefs({ sidebarActivityDays });
  usePrefs.setState({ sidebarActivityDays });
}

export function setHideDisabledAgentHistory(hideDisabledAgentHistory: boolean) {
  savePrefs({ hideDisabledAgentHistory });
  usePrefs.setState({ hideDisabledAgentHistory });
}

export function setSidebarCollapsed(sidebarCollapsed: boolean) {
  savePrefs({ sidebarCollapsed });
  usePrefs.setState({ sidebarCollapsed });
}

export function setSidebarScope(sidebarScope: SidebarScope) {
  savePrefs({ sidebarScope }, true);
  usePrefs.setState({ sidebarScope });
}

export function setSidebarOrder(sidebarOrder: SidebarOrder) {
  savePrefs({ sidebarOrder });
  usePrefs.setState({ sidebarOrder });
}

export function setSidebarGroupOpen(key: string, open: boolean) {
  const sidebarGroupsOpen = { ...usePrefs.getState().sidebarGroupsOpen, [key]: open };
  savePrefs({ sidebarGroupsOpen });
  usePrefs.setState({ sidebarGroupsOpen });
}

export function setDrawerWidth(width: number) {
  const drawerWidth = clampDrawerWidth(width);
  savePrefs({ drawerWidth });
  usePrefs.setState({ drawerWidth });
}

export function setBypassMemoryScope(bypassMemoryScope: BypassMemoryScope) {
  savePrefs({ bypassMemoryScope });
  usePrefs.setState({ bypassMemoryScope });
}

export function setComposerShowLimits(composerShowLimits: boolean) {
  savePrefs({ composerShowLimits });
  usePrefs.setState({ composerShowLimits });
}

export function setComposerShowContext(composerShowContext: boolean) {
  savePrefs({ composerShowContext });
  usePrefs.setState({ composerShowContext });
}

export function setUsageDisplay(usageDisplay: UsageDisplay) {
  savePrefs({ usageDisplay });
  usePrefs.setState({ usageDisplay });
}

export function addRecentHost(origin: string) {
  const recentHosts = sanitizeRecentHosts([origin, ...usePrefs.getState().recentHosts]);
  savePrefs({ recentHosts }, true);
  usePrefs.setState({ recentHosts });
}

export function removeRecentHost(origin: string) {
  const recentHosts = usePrefs.getState().recentHosts.filter((host) => host !== origin);
  const hostNames = { ...usePrefs.getState().hostNames };
  delete hostNames[origin];
  savePrefs({ recentHosts }, true);
  savePrefs({ hostNames }, true);
  usePrefs.setState({ recentHosts, hostNames });
}

export function setHostName(origin: string, name: string) {
  const next = sanitizeHostNames({ ...usePrefs.getState().hostNames, [origin]: name });
  savePrefs({ hostNames: next }, true);
  usePrefs.setState({ hostNames: next });
}

export function saveSessionPreset(preset: SessionPreset) {
  const next = sanitizeSessionPresets([preset, ...usePrefs.getState().sessionPresets.filter((p) => p.id !== preset.id)]);
  savePrefs({ sessionPresets: next }, true);
  usePrefs.setState({ sessionPresets: next });
}

export function removeSessionPreset(id: string) {
  const next = usePrefs.getState().sessionPresets.filter((p) => p.id !== id);
  savePrefs({ sessionPresets: next }, true);
  usePrefs.setState({ sessionPresets: next });
}

export function saveTeamPreset(preset: TeamPreset) {
  const next = sanitizeTeamPresets([preset, ...usePrefs.getState().teamPresets.filter((p) => p.name !== preset.name)]);
  savePrefs({ teamPresets: next }, true);
  usePrefs.setState({ teamPresets: next });
}

export function removeTeamPreset(id: string) {
  const next = usePrefs.getState().teamPresets.filter((p) => p.id !== id);
  savePrefs({ teamPresets: next }, true);
  usePrefs.setState({ teamPresets: next });
}

function normCwd(cwd: string | null | undefined) {
  return cwd ? cwd.replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "").toLowerCase() : null;
}

/** Resolves remembered overrides for an agent against its currently reported options. */
export function resolveSavedAgentOptions(
  agentId: string,
  cwd: string | null,
  options: { id: string; category: string; currentValue: string; choices: { value: string; danger: boolean }[] }[],
  scope: BypassMemoryScope,
): Record<string, string> {
  const memory = data.agentOptions?.[agentId];
  if (!memory) return {};
  const out: Record<string, string> = {};
  const valid = (option: (typeof options)[number], value: string | undefined) =>
    !!value && option.choices.some((choice) => choice.value === value);

  const modelOption = options.find((option) => option.category === "model");
  let activeModel = modelOption?.currentValue ?? "";
  if (modelOption) {
    const savedModel = memory.model ?? memory.options?.[modelOption.id];
    if (valid(modelOption, savedModel) && savedModel !== modelOption.currentValue) {
      out[modelOption.id] = savedModel!;
      activeModel = savedModel!;
    }
  }

  const projectKey = normCwd(cwd);
  for (const option of options) {
    if (option.category === "model") continue;
    let candidate: string | undefined;
    if (option.category === "thought_level" && activeModel) {
      candidate = memory.byModel?.[activeModel]?.[option.id];
    }
    if (!candidate) {
      const dangerSource = scope === "global" ? memory.danger : projectKey ? memory.dangerByProject?.[projectKey] : undefined;
      candidate = dangerSource?.[option.id] ?? memory.options?.[option.id];
    }
    if (!valid(option, candidate) || candidate === option.currentValue) continue;
    const choice = option.choices.find((entry) => entry.value === candidate);
    if (choice?.danger && scope === "project" && !projectKey) continue;
    out[option.id] = candidate!;
  }
  return out;
}

/** Saves an explicit user option change (or removes it when restored to the agent's default). */
export function rememberAgentOption(
  agentId: string,
  cwd: string | null,
  option: { id: string; category: string; choices: { value: string; danger: boolean }[] },
  value: string,
  defaultValue: string | undefined,
  activeModel: string | undefined,
  scope: BypassMemoryScope,
) {
  const all = { ...(data.agentOptions ?? {}) };
  const prev = all[agentId] ?? {};
  const next: AgentOptionMemory = {
    model: prev.model,
    options: { ...(prev.options ?? {}) },
    byModel: { ...(prev.byModel ?? {}) },
    danger: { ...(prev.danger ?? {}) },
    dangerByProject: { ...(prev.dangerByProject ?? {}) },
  };
  const isDefault = value === defaultValue;
  if (option.category === "model") next.model = isDefault ? undefined : value;
  const choice = option.choices.find((entry) => entry.value === value);
  const projectKey = normCwd(cwd);

  if (option.category === "thought_level" && activeModel) {
    const map = { ...(next.byModel![activeModel] ?? {}) };
    if (isDefault) delete map[option.id];
    else map[option.id] = value;
    if (Object.keys(map).length === 0) delete next.byModel![activeModel];
    else next.byModel![activeModel] = map;
  } else if (choice?.danger) {
    delete next.options![option.id];
    if (scope === "global") {
      if (isDefault) delete next.danger![option.id];
      else next.danger![option.id] = value;
    } else if (projectKey) {
      const map = { ...(next.dangerByProject![projectKey] ?? {}) };
      if (isDefault) delete map[option.id];
      else map[option.id] = value;
      if (Object.keys(map).length === 0) delete next.dangerByProject![projectKey];
      else next.dangerByProject![projectKey] = map;
    }
  } else {
    // Switching away from a danger mode clears any stored danger override for this option.
    delete next.danger![option.id];
    if (projectKey && next.dangerByProject![projectKey]) {
      const map = { ...next.dangerByProject![projectKey] };
      delete map[option.id];
      if (Object.keys(map).length === 0) delete next.dangerByProject![projectKey];
      else next.dangerByProject![projectKey] = map;
    }
    if (isDefault) delete next.options![option.id];
    else next.options![option.id] = value;
  }

  all[agentId] = next;
  savePrefs({ agentOptions: all }, true);
}

export function getTabGroups(): TabGroupsMap {
  return sanitizeTabGroups(data.tabGroups);
}

export function addTabToGroup(rootId: string, newThreadId: string, afterThreadId?: string) {
  const next = addTabToGroupMap(getTabGroups(), rootId, newThreadId, afterThreadId);
  savePrefs({ tabGroups: next }, true);
}

export function rememberGroupActiveTab(threadId: string) {
  const next = setGroupActiveTab(getTabGroups(), threadId);
  if (next) savePrefs({ tabGroups: next });
}

export function replaceTabInGroups(oldThreadId: string, newThreadId: string) {
  const next = replaceTabInGroupsMap(getTabGroups(), oldThreadId, newThreadId);
  if (next) savePrefs({ tabGroups: next }, true);
}

export function closeTabInGroups(threadId: string) {
  const result = closeTabInGroupsMap(getTabGroups(), threadId);
  if (result.archivedId) savePrefs({ tabGroups: result.next }, true);
  return result;
}

export function removeThreadFromGroups(threadId: string) {
  const next = removeThreadFromGroupsMap(getTabGroups(), threadId);
  if (next) savePrefs({ tabGroups: next }, true);
}
