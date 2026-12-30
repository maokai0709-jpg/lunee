import {
  BellIcon,
  BotIcon,
  ChartColumnIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  GlobeIcon,
  HardDriveIcon,
  InfoIcon,
  KeyboardIcon,
  KeyRoundIcon,
  MessageSquareIcon,
  MicIcon,
  MonitorIcon,
  MoonIcon,
  PaletteIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  SmartphoneIcon,
  SunIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { client } from "~/api/client";
import type {
  AgentInfo,
  AgentSettings,
  CustomAcpAgent,
  BadgeClearMode,
  BadgeScope,
  NotificationMode,
  NotificationSettings,
  NotificationSound,
  Pairing,
  Settings,
  StorageKind,
  StoragePartKind,
  StorageStatus,
  UsageStatsResult,
  VoiceSettings,
} from "~/api/types";
import { RpcFailure } from "~/api/protocol";
import type { LanInterface } from "~/api/bindings/LanInterface";
import type { PushStatus } from "~/api/bindings/PushStatus";
import type { RemoteSetParams } from "~/api/bindings/RemoteSetParams";
import type { TailscaleStatus } from "~/api/bindings/TailscaleStatus";
import { htmlLangTag, LOCALE_LABELS, LOCALES, useLang, useT } from "~/i18n";
import { canOpenRemoteHost, canPickSystemFolder, getLaunchAtLogin, pickSystemFolder, setLaunchAtLogin, switchToRemoteHost, syncDesktopHosts, useDesktopChrome } from "~/lib/desktopChrome";
import { formatBytes, formatCredits, relativeTime, shortVersion } from "~/lib/format";
import { disablePush, enablePush, pushBlocker } from "~/lib/push";
import {
  COMMANDS,
  type CommandId,
  bindingProblem,
  defaultBinding,
  formatShortcut,
  isBareShortcut,
  SEND_KEYS,
  type SendKey,
  shortcutFromEvent,
  useBinding,
} from "~/lib/keyboard";
import {
  hasPopup,
  hasSound,
  NOTIFICATION_SOUNDS,
  playNotificationChime,
  resolvedNotificationSettings,
  unlockNotificationAudio,
} from "~/lib/notifications";
import { cn, copyText, isMac } from "~/lib/utils";
import {
  type BypassMemoryScope,
  type ChatWidth,
  type FontScale,
  type GlassStrength,
  type LanguagePref,
  type SidebarOrder,
  type ThemePref,
  type UsageDisplay,
  fontScaleForSize,
  MAX_CHAT_FONT_SIZE,
  MIN_CHAT_FONT_SIZE,
  addRecentHost,
  removeRecentHost,
  setBypassMemoryScope,
  setChatFontSize,
  setChatWidth,
  setCodeWrap,
  setComposerShowContext,
  setComposerShowLimits,
  setFontMono,
  setFontSans,
  setFontScale,
  setGlassStrength,
  setHideDisabledAgentHistory,
  setKeybinding,
  setLanguage,
  setPaperGrain,
  resetKeybindings,
  setSendKey,
  setSidebarActivityDays,
  setSidebarOrder,
  setTheme,
  setUsageDisplay,
  usePrefs,
} from "~/state/prefs";
import { type SettingsSection, actions, useCanManageHost, useIsLocalDesktop, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { AgentIcon } from "../AgentIcon";
import { LuneeMark } from "../LuneeMark";
import { FolderBrowser } from "../FolderBrowser";
import { envText, parseEnv, useAgentDraft } from "./agentDraft";
import { AgentIconField, CustomAgents } from "./CustomAgents";
import { SignInMethods } from "../SignIn";
import { formatVoiceSize, voiceModelDescription, voiceModelLabel, voiceProgressLabel } from "../chat/VoiceButton";
import { Markdown } from "../chat/Markdown";
import { limitBarTone, limitTone, rateLimitSource, resetLabel, shortLimitLabel, shownPercent, snapshotAge } from "../chat/RateLimits";
import { QrCodeSvg } from "../QrCode";
import { MobileSidebarButton } from "../Shell";
import { useHeaderChromeClass, useWindowDragProps } from "../WindowChrome";
import { ThemeGallery } from "./ThemeStudio";
import { FontPicker } from "./FontPicker";
import { useNow } from "../hooks";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogPopup,
  DialogTitle,
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
  Tip,
} from "../ui/overlay";
import { Badge, Input, Kbd, Label, Spinner, Switch, Textarea } from "../ui/primitives";
import { Segmented } from "../ui/segmented";

interface NavItem {
  id: SettingsSection;
  icon: typeof BotIcon;
  tone: string;
  keywords: string;
}

const NAV_GROUPS: { key: "settings.group.basics" | "settings.group.workspace" | "settings.group.system"; items: NavItem[] }[] = [
  {
    key: "settings.group.basics",
    items: [
      { id: "general", icon: SlidersHorizontalIcon, tone: "bg-blue-500/14 text-blue-600 dark:bg-blue-500/22 dark:text-blue-300", keywords: "language editor idle startup tray 语言 编辑器 空闲 托盘 开机" },
      { id: "appearance", icon: PaletteIcon, tone: "bg-pink-500/14 text-pink-600 dark:bg-pink-500/22 dark:text-pink-300", keywords: "theme wallpaper glass font size width dark light 主题 壁纸 玻璃 通透度 字体 字号 宽度 浅色 深色" },
      { id: "notifications", icon: BellIcon, tone: "bg-rose-500/14 text-rose-600 dark:bg-rose-500/22 dark:text-rose-300", keywords: "notification sound push badge alert 通知 声音 推送 角标 提醒" },
      { id: "keyboard", icon: KeyboardIcon, tone: "bg-amber-500/14 text-amber-600 dark:bg-amber-500/22 dark:text-amber-300", keywords: "keyboard shortcut send key enter 快捷键 发送" },
    ],
  },
  {
    key: "settings.group.workspace",
    items: [
      { id: "threads", icon: MessageSquareIcon, tone: "bg-indigo-500/14 text-indigo-600 dark:bg-indigo-500/22 dark:text-indigo-300", keywords: "threads sidebar history title commit git permission bypass 会话 侧边栏 历史 标题 提交 权限" },
      { id: "agents", icon: BotIcon, tone: "bg-emerald-500/14 text-emerald-600 dark:bg-emerald-500/22 dark:text-emerald-300", keywords: "agents claude codex acp qoder codebuddy prompt binary 代理 提示词" },
      { id: "usage", icon: ChartColumnIcon, tone: "bg-orange-500/14 text-orange-600 dark:bg-orange-500/22 dark:text-orange-300", keywords: "usage quota rate limit token cost credits context 用量 额度 限额 积分 费用 上下文" },
      { id: "voice", icon: MicIcon, tone: "bg-sky-500/14 text-sky-600 dark:bg-sky-500/22 dark:text-sky-300", keywords: "voice speech whisper mic transcription 语音 听写 麦克风" },
    ],
  },
  {
    key: "settings.group.system",
    items: [
      { id: "remote", icon: GlobeIcon, tone: "bg-teal-500/14 text-teal-600 dark:bg-teal-500/22 dark:text-teal-300", keywords: "remote lan tailscale tls pairing device 远程 局域网 配对 设备" },
      { id: "storage", icon: HardDriveIcon, tone: "bg-cyan-500/14 text-cyan-600 dark:bg-cyan-500/22 dark:text-cyan-300", keywords: "storage cache cleanup folder disk 存储 清理 缓存 目录" },
      { id: "about", icon: InfoIcon, tone: "bg-violet-500/14 text-violet-600 dark:bg-violet-500/22 dark:text-violet-300", keywords: "about version update release host protocol 关于 版本 更新 主机" },
    ],
  },
];

function SettingsNav({ section, compact }: { section: SettingsSection; compact?: boolean }) {
  const t = useT();
  const updateAvailable = useStore((s) => !!s.updateCheck?.available);
  const [navQuery, setNavQuery] = useState("");
  const needle = navQuery.trim().toLowerCase();

  const visibleGroups = NAV_GROUPS.map((group) => ({
    ...group,
    items: needle
      ? group.items.filter(
          (item) =>
            t(`settings.${item.id}`).toLowerCase().includes(needle) ||
            item.keywords.toLowerCase().includes(needle),
        )
      : group.items,
  })).filter((group) => group.items.length > 0);

  return (
    <nav className={cn("flex min-h-0 flex-col gap-2", compact ? "shrink-0 border-b border-foreground/[0.06] px-(--workspace-gutter) pb-2.5 dark:border-white/[0.07]" : "flex-1 overflow-y-auto px-3 pb-4")}>
      <div className="relative shrink-0">
        <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          type="search"
          value={navQuery}
          aria-label={t("settings.search")}
          placeholder={t("settings.search")}
          onChange={(event) => setNavQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && navQuery) {
              event.stopPropagation();
              setNavQuery("");
            }
          }}
          className="h-8 rounded-xl border-foreground/[0.08] bg-popover/60 ps-8 pe-7 text-xs backdrop-blur-sm dark:border-white/[0.09] dark:bg-white/[0.05]"
        />
        {navQuery ? (
          <button
            type="button"
            aria-label={t("common.clear")}
            onClick={() => setNavQuery("")}
            className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-3" />
          </button>
        ) : null}
      </div>
      {visibleGroups.length === 0 ? (
        <p className="px-2 py-3 text-xs text-muted-foreground">{t("settings.searchEmpty")}</p>
      ) : (
        <div className={cn("flex gap-1", compact ? "overflow-x-auto [scrollbar-width:none]" : "flex-col gap-4")}>
          {visibleGroups.map((group) => (
            <div key={group.key} className={cn("flex shrink-0 gap-1", !compact && "flex-col gap-0.5")}>
              {!compact ? (
                <div className="px-2.5 pb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground/75">
                  {t(group.key)}
                </div>
              ) : null}
              {group.items.map(({ id, icon: Icon, tone }) => {
                const active = section === id;
                return (
                  <button
                    key={id}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => actions.navigate({ view: "settings", section: id }, true)}
                    className={cn(
                      "flex h-9 shrink-0 items-center gap-2.5 rounded-xl px-2 text-sm transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                      active
                        ? "bg-popover/90 font-medium text-foreground shadow-[0_1px_4px_rgb(24_32_62/8%),0_0_0_0.5px_rgb(24_32_62/6%)] dark:bg-white/[0.11] dark:shadow-[inset_0_1px_0_rgb(255_255_255/10%),0_2px_6px_rgb(0_0_0/30%)]"
                        : "text-foreground/78 hover:bg-foreground/[0.045] hover:text-foreground dark:hover:bg-white/[0.05]",
                    )}
                  >
                    <span className={cn("inline-flex size-6 shrink-0 items-center justify-center rounded-lg", tone)}>
                      <Icon className="size-3.5" />
                    </span>
                    <span className="truncate">{t(`settings.${id}`)}</span>
                    {id === "about" && updateAvailable ? (
                      <span className="ms-auto size-2 shrink-0 rounded-full bg-primary shadow-[0_0_6px_var(--primary)]" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </nav>
  );
}

/** Desktop left-sidebar navigation shown while Settings is open. */
export function SettingsSidebar({ section }: { section: SettingsSection }) {
  const drag = useWindowDragProps();
  const chromeClass = useHeaderChromeClass("sidebar");
  return (
    <div className="flex h-full min-h-0 flex-col select-none">
      <div {...drag} data-sidebar-topbar className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center justify-between gap-2 ps-3 pe-2", chromeClass)} />
      <div className="pt-1" />
      <SettingsNav section={section} />
    </div>
  );
}

export function SettingsView({ section }: { section: SettingsSection }) {
  const t = useT();
  const drag = useWindowDragProps();
  const chromeClass = useHeaderChromeClass("main-full");
  const closeSettings = () => {
    if (!actions.goBack()) actions.navigate({ view: "empty" });
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header {...drag} className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 px-(--workspace-gutter)", chromeClass)}>
        <MobileSidebarButton />
        <h1 className="text-sm font-medium text-muted-foreground">{t(`settings.${section}`)}</h1>
        <Tip label={t("common.close")}>
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={t("common.close")}
            onClick={closeSettings}
            className="ms-auto rounded-full hover:bg-foreground/[0.08] hover:text-foreground dark:hover:bg-white/[0.1]"
          >
            <XIcon className="size-4" />
          </Button>
        </Tip>
      </header>
      <div className="md:hidden">
        <SettingsNav section={section} compact />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-2xl px-(--workspace-gutter) pt-3 pb-16 md:px-8 md:pt-4">
          {section === "general" ? <GeneralSection /> : null}
          {section === "threads" ? <ThreadsSection /> : null}
          {section === "appearance" ? <AppearanceSection /> : null}
          {section === "notifications" ? <NotificationsSection /> : null}
          {section === "keyboard" ? <KeyboardSection /> : null}
          {section === "agents" ? <AgentsSection /> : null}
          {section === "usage" ? <UsageSection /> : null}
          {section === "voice" ? <VoiceSection /> : null}
          {section === "remote" ? <RemoteSection /> : null}
          {section === "storage" ? <StorageSection /> : null}
          {section === "about" ? <AboutSection /> : null}
        </div>
      </div>
    </div>
  );
}

function SectionTitle({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="mb-3.5 flex items-center justify-between gap-3">
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      {action}
    </div>
  );
}

function Group({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "divide-y divide-foreground/[0.06] overflow-hidden rounded-2xl border border-white/60 bg-popover/78 shadow-[inset_0_1px_0_rgb(255_255_255/70%),0_6px_18px_-8px_rgb(22_30_58/12%)] backdrop-blur-md dark:divide-white/[0.07] dark:border-white/[0.1] dark:bg-card/72 dark:shadow-[inset_0_1px_0_rgb(255_255_255/8%),0_8px_22px_-10px_rgb(0_0_0/52%)]",
        className,
      )}
    >
      {children}
    </div>
  );
}

function Row({ label, hint, labelId, children }: { label: ReactNode; hint?: ReactNode; labelId?: string; children?: ReactNode }) {
  return (
    <div className="@container">
      <div className="flex flex-col gap-3 px-4 py-3 @min-[32rem]:grid @min-[32rem]:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]:items-center @min-[32rem]:gap-8">
        <div className="min-w-0">
          <div id={labelId} className="text-sm font-medium text-foreground">{label}</div>
          {hint ? <div className="mt-0.5 max-w-2xl text-pretty text-xs text-muted-foreground">{hint}</div> : null}
        </div>
        {children ? <div className="flex shrink-0 items-center gap-2 @max-[32rem]:self-end">{children}</div> : null}
      </div>
    </div>
  );
}

function countdown(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function displayPath(path: string | null) {
  return path?.startsWith("\\\\?\\") ? path.slice(4) : (path ?? "");
}

function useSettings() {
  const settings = useStore((s) => s.settings);
  useEffect(() => {
    client()
      .request("settings.get", {})
      .then(actions.setSettings)
      .catch((error) => toast.error(errorMessage(error)));
  }, []);
  const update = async (patch: unknown) => {
    try {
      const next = await client().request("settings.update", { patch: patch as never });
      actions.setSettings(next);
      return next;
    } catch (error) {
      toast.error(errorMessage(error));
      return null;
    }
  };
  return { settings, update };
}

function AgentsSection() {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const { settings, update } = useSettings();
  const [refreshing, setRefreshing] = useState(false);
  const [showMoreAgents, setShowMoreAgents] = useState<boolean | null>(null);
  const builtinIds = useStore((s) => s.app?.builtinAgentIds) ?? [];
  const customList = settings?.customAcpAgents ?? [];
  const isCustom = (id: string) => !builtinIds.includes(id) && customList.some((c) => c.id === id);
  const saveAndRefresh = async (patch: unknown) => {
    const next = await update(patch);
    if (next) {
      const refreshed = await client().request("agents.refresh", {}).catch(() => null);
      if (refreshed) useStore.setState({ agents: refreshed.agents });
    }
    return next;
  };
  const listed = agents.filter((agent, index) => agents.findIndex((other) => other.id === agent.id) === index);
  const isPrimaryAgent = (agent: AgentInfo) =>
    agent.installed || isCustom(agent.id) || Boolean(settings?.agents[agent.id]?.binaryPath);
  const byEnabled = (a: AgentInfo, b: AgentInfo) =>
    Number(Boolean(settings?.agents[b.id]?.enabled)) - Number(Boolean(settings?.agents[a.id]?.enabled));
  const installedAgents = listed.filter(isPrimaryAgent).sort(byEnabled);
  const uninstalledAgents = listed.filter((agent) => !isPrimaryAgent(agent)).sort(byEnabled);
  const expandedMore = showMoreAgents ?? installedAgents.length === 0;
  return (
    <section>
      <SectionTitle
        title={t("settings.agents")}
        action={
          <Button
            size="sm"
            variant="outline"
            disabled={refreshing}
            onClick={() => {
              setRefreshing(true);
              actions
                .refreshAgents()
                .catch((error) => toast.error(errorMessage(error)))
                .finally(() => setRefreshing(false));
            }}
          >
            {refreshing ? <Spinner className="size-3.5" /> : <RefreshCwIcon />}
            {t("settings.refreshAgents")}
          </Button>
        }
      />
      <SystemPromptCard settings={settings} onSave={update} />
      <div className="flex flex-col gap-3">
        {installedAgents.map((agent) => (
          <AgentCard
            key={agent.id}
            agent={agent}
            settings={settings?.agents[agent.id]}
            custom={isCustom(agent.id)}
            customEntry={customList.find((c) => c.id === agent.id)}
            customList={customList}
            onSave={update}
            onSaveCustom={saveAndRefresh}
          />
        ))}
      </div>
      {uninstalledAgents.length > 0 ? (
        <div className="mt-4">
          <button
            type="button"
            aria-expanded={expandedMore}
            onClick={() => setShowMoreAgents(!expandedMore)}
            className="flex cursor-pointer items-center gap-2 rounded-md py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            <ChevronDownIcon className={cn("size-3.5 transition-transform", !expandedMore && "-rotate-90")} />
            {t("settings.moreAgents", { n: uninstalledAgents.length })}
          </button>
          {expandedMore ? (
            <div className="mt-2 flex flex-col gap-3">
              {uninstalledAgents.map((agent) => (
                <AgentCard
                  key={agent.id}
                  agent={agent}
                  settings={settings?.agents[agent.id]}
                  custom={isCustom(agent.id)}
                  customEntry={customList.find((c) => c.id === agent.id)}
                  customList={customList}
                  onSave={update}
                  onSaveCustom={saveAndRefresh}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      <CustomAgents
        settings={settings}
        reservedIds={[...new Set([...builtinIds, ...listed.filter((agent) => !isCustom(agent.id)).map((agent) => agent.id)])]}
        onSave={saveAndRefresh}
      />
    </section>
  );
}

function SystemPromptCard({
  settings,
  onSave,
}: {
  settings: Settings | null;
  onSave: (patch: unknown) => Promise<Settings | null>;
}) {
  const t = useT();
  const canManage = useCanManageHost();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const saved = settings?.systemPrompt?.trim() ?? "";

  const openEditor = () => {
    setDraft(settings?.systemPrompt ?? "");
    setOpen(true);
  };

  const save = async () => {
    setSaving(true);
    try {
      const next = await onSave({ systemPrompt: draft.trim() || null });
      if (next) setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Group className="mb-4">
      <div className="flex items-center justify-between gap-4 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{t("settings.systemPrompt")}</div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            {t("settings.systemPromptHint")}
          </div>
          {saved ? (
            <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground/80" title={saved}>
              {saved}
            </div>
          ) : null}
        </div>
        <Button size="sm" variant="outline" disabled={!settings || !canManage} onClick={openEditor}>
          {t("settings.systemPromptEdit")}
        </Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-lg p-5">
          <DialogTitle>{t("settings.systemPrompt")}</DialogTitle>
          <DialogDescription className="mt-1">{t("settings.systemPromptHint")}</DialogDescription>
          <div className="mt-4 grid gap-3">
            <Textarea
              autoFocus
              rows={8}
              disabled={saving}
              placeholder={t("settings.systemPromptPlaceholder")}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => setOpen(false)}>
                {t("common.cancel")}
              </Button>
              <Button type="button" size="sm" disabled={saving} onClick={() => void save()}>
                {t("common.save")}
              </Button>
            </div>
          </div>
        </DialogPopup>
      </Dialog>
    </Group>
  );
}

function AgentCard({
  agent,
  settings,
  custom,
  customEntry,
  customList,
  onSave,
  onSaveCustom,
}: {
  agent: AgentInfo;
  settings: AgentSettings | undefined;
  custom: boolean;
  customEntry?: CustomAcpAgent;
  customList?: CustomAcpAgent[];
  onSave: (patch: unknown) => Promise<Settings | null>;
  onSaveCustom: (patch: unknown) => Promise<Settings | null>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const canManage = useCanManageHost();
  const current: AgentSettings = settings ?? { enabled: false, binaryPath: null, extraArgs: [], env: {} };
  const { binary, setBinary, args, setArgs, env, setEnv } = useAgentDraft(current);
  const [customName, setCustomName] = useState(customEntry?.name ?? agent.name);
  const [customCommand, setCustomCommand] = useState(customEntry?.command ?? "");
  const [customArgs, setCustomArgs] = useState((customEntry?.args ?? []).join("\n"));
  const [customEnv, setCustomEnv] = useState(envText(customEntry?.env ?? {}));
  const [customIcon, setCustomIcon] = useState<string | null>(customEntry?.icon ?? null);
  useEffect(() => {
    if (!customEntry) return;
    setCustomName(customEntry.name);
    setCustomCommand(customEntry.command);
    setCustomArgs(customEntry.args.join("\n"));
    setCustomEnv(envText(customEntry.env));
    setCustomIcon(customEntry.icon ?? null);
  }, [customEntry]);

  const provider = agent.auth.provider;
  const authBadge = provider && agent.auth.state !== "required" ? (
    <Badge variant="info">{t("settings.via", { provider })}</Badge>
  ) : agent.auth.state === "ok" ? (
    <Badge variant="success">{agent.auth.account ?? t("settings.authOk")}</Badge>
  ) : agent.auth.state === "required" ? (
      <Badge variant="warning">
        <KeyRoundIcon />
        {t("settings.authRequired")}
      </Badge>
    ) : null;

  const save = () => {
    if (customEntry && customList) {
      const name = customName.trim();
      const command = customCommand.trim();
      if (!name || !command) return;
      const updated: CustomAcpAgent = {
        ...customEntry,
        name,
        command,
        args: customArgs.split("\n").map((a: string) => a.trim()).filter(Boolean),
        env: parseEnv(customEnv),
        icon: customIcon,
      };
      void onSaveCustom({
        customAcpAgents: customList.map((item) => (item.id === customEntry.id ? updated : item)),
      });
      return;
    }
    void onSave({
      agents: {
        [agent.id]: {
          enabled: current.enabled,
          binaryPath: binary.trim() || null,
          extraArgs: args.split("\n").map((a) => a.trim()).filter(Boolean),
          env: parseEnv(env),
        },
      },
    });
  };

  return (
    <Group>
      <div className="flex items-center gap-3 px-4 py-3">
        <AgentIcon agentId={agent.id} className="size-6" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{agent.name}</span>
            {agent.version ? <span className="text-xs tabular-nums text-muted-foreground" title={agent.version}>{shortVersion(agent.version)}</span> : null}
            {custom ? <Badge variant="outline">{t("settings.customAgent")}</Badge> : null}
            {!current.enabled ? <Badge variant="secondary">{t("settings.disabled")}</Badge> : null}
            {agent.installed ? authBadge : <Badge variant="error">{t("settings.notInstalled")}</Badge>}
          </div>
          {provider ? (
            <div className="mt-0.5 truncate text-xs text-muted-foreground">
              {t("settings.routing", { provider })}
              {agent.auth.endpoint ? <span className="font-mono text-[11px]"> · {agent.auth.endpoint}</span> : null}
              {agent.auth.account ? <span className="text-muted-foreground/70"> · {t("settings.localSignIn", { account: agent.auth.account })}</span> : null}
            </div>
          ) : null}
          <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={agent.path ?? undefined}>
            {displayPath(agent.path) || "—"}
          </div>
          {agent.error ? <div className="mt-0.5 text-xs text-destructive-foreground">{agent.error}</div> : null}
        </div>
        <Switch checked={current.enabled} disabled={!canManage} aria-label={t("settings.enabled")} onCheckedChange={(enabled) => void onSave({ agents: { [agent.id]: { enabled } } })} />
      </div>
      {agent.installed && agent.rateLimits && agent.rateLimits.length > 0 ? <AgentRateLimits agent={agent} /> : null}
      {agent.installed && (agent.auth.state === "required" || (agent.auth.state !== "ok" && agent.auth.methods.length > 0)) ? (
        <div className={cn("flex flex-col gap-2 px-4 py-2.5", agent.auth.state === "required" && "bg-warning-surface/50")}>
          <span className="text-xs text-muted-foreground">{t(agent.auth.state === "required" ? "composer.signInHint" : "settings.signInOptional", { agent: agent.name })}</span>
          <SignInMethods agent={agent} size="xs" />
        </div>
      ) : null}
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-4 py-2 text-left text-xs font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground"
      >
        <ChevronDownIcon className={cn("size-3.5 transition-transform", !open && "-rotate-90")} />
        {customEntry
          ? `${t("custom.icon")} · ${t("custom.name")} · ${t("custom.command")}`
          : `${t("settings.binaryOverride")} · ${t("settings.extraArgs")} · ${t("settings.env")}`}
      </button>
      {open ? (
        <div className="flex flex-col gap-3 px-4 py-3">
          {customEntry && customList ? (
            <>
              <AgentIconField value={customIcon} onChange={setCustomIcon} />
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label>{t("custom.name")}</Label>
                  <Input value={customName} onChange={(e) => setCustomName(e.target.value)} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label>{t("custom.command")}</Label>
                  <Input value={customCommand} onChange={(e) => setCustomCommand(e.target.value)} className="font-mono text-xs sm:text-xs" />
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label>{t("settings.extraArgs")}</Label>
                  <Textarea rows={3} value={customArgs} onChange={(e) => setCustomArgs(e.target.value)} />
                  <span className="text-xs text-muted-foreground">{t("settings.extraArgsHint")}</span>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label>{t("settings.env")}</Label>
                  <Textarea rows={3} value={customEnv} onChange={(e) => setCustomEnv(e.target.value)} />
                  <span className="text-xs text-muted-foreground">{t("settings.envHint")}</span>
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive-foreground hover:bg-error-surface hover:text-destructive-foreground"
                  onClick={() => void onSaveCustom({ customAcpAgents: customList.filter((item) => item.id !== customEntry.id) })}
                >
                  {t("custom.remove")}
                </Button>
                <Button size="sm" disabled={!customName.trim() || !customCommand.trim()} onClick={save}>
                  {t("common.save")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-col gap-1.5">
                <Label>{t("settings.binaryOverride")}</Label>
                <Input value={binary} placeholder={agent.path ?? ""} onChange={(e) => setBinary(e.target.value)} className="font-mono text-xs sm:text-xs" />
                <span className="text-xs text-muted-foreground">{t("settings.binaryOverrideHint")}</span>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label>{t("settings.extraArgs")}</Label>
                  <Textarea rows={3} value={args} onChange={(e) => setArgs(e.target.value)} />
                  <span className="text-xs text-muted-foreground">{t("settings.extraArgsHint")}</span>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label>{t("settings.env")}</Label>
                  <Textarea rows={3} value={env} onChange={(e) => setEnv(e.target.value)} />
                  <span className="text-xs text-muted-foreground">{t("settings.envHint")}</span>
                </div>
              </div>
              <div className="flex justify-end">
                <Button size="sm" onClick={save}>
                  {t("common.save")}
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </Group>
  );
}

function AgentRateLimits({ agent }: { agent: AgentInfo }) {
  const t = useT();
  const display = usePrefs((s) => s.usageDisplay);
  const now = useNow(30_000);
  const { limits, updatedAt, provider, source } = rateLimitSource(null, agent);
  const labels = limits.map((limit) => limit.label);
  const age = snapshotAge(updatedAt, now, t);
  return (
    <div className="flex flex-col gap-1.5 px-4 py-2.5">
      {limits.map((limit) => {
        const percent = shownPercent(limit, display);
        const reset = resetLabel(limit, now, t);
        return (
          <div key={limit.label} className="flex flex-col gap-0.5">
            <div className="flex items-center gap-3 text-xs tabular-nums">
              <span className="w-24 min-w-0 truncate text-muted-foreground" title={limit.label}>
                {shortLimitLabel(limit.label, labels)}
              </span>
              <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
                <div className={cn("h-full rounded-full", limitBarTone(limit))} style={{ width: `${percent}%` }} />
              </div>
              <span className={cn("w-20 shrink-0 text-right", limitTone(limit))}>
                {t(display === "used" ? "usage.used" : "usage.remaining", { n: percent })}
              </span>
              <span className="w-28 min-w-0 truncate text-right text-muted-foreground/80">{reset ?? ""}</span>
            </div>
            {limit.detail ? <div className="text-[11px] text-muted-foreground/75">{limit.detail}</div> : null}
          </div>
        );
      })}
      {age || source || provider ? (
        <div className="text-[11px] text-muted-foreground/80">
          {[source, age, provider ? t("usage.viaLocal", { provider }) : null].filter(Boolean).join(" · ")}
        </div>
      ) : null}
    </div>
  );
}

const CLEANUP_MODEL_ID = "cleanup-qwen3-4b";
type CleanupMode = "off" | "clean" | "polish";
type CleanupProvider = "local" | "endpoint";

function VoiceProgressBar({
  stage,
  downloadedBytes,
  totalBytes,
  percent,
}: {
  stage: string | undefined;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-1.5 px-4 py-3">
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div className="h-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
      </div>
      <div className="flex items-center justify-between text-xs tabular-nums text-muted-foreground">
        <span>{voiceProgressLabel(t, stage)}</span>
        <span>{totalBytes ? `${formatVoiceSize(downloadedBytes)} / ${formatVoiceSize(totalBytes)}` : `${percent}%`}</span>
      </div>
    </div>
  );
}

function VoiceSection() {
  const t = useT();
  const voice = useStore((s) => s.voice);
  const progress = useStore((s) => s.voiceProgress);
  const { settings, update } = useSettings();
  const [pendingModel, setPendingModel] = useState<string | null>(null);
  const editable = !!settings;

  useEffect(() => {
    void actions.refreshVoice();
  }, []);

  const installing = !!voice?.installing || (!!progress && !progress.done);
  const installingCleanup = installing && (pendingModel === CLEANUP_MODEL_ID || progress?.stage === "downloading cleanup");
  const installingAsr = installing && !installingCleanup;
  const percent = progress && progress.totalBytes > 0 ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100)) : 0;

  const saveVoice = async (patch: Partial<VoiceSettings>): Promise<boolean> => {
    const updated = await update({ voice: patch });
    if (!updated) return false;
    await actions.refreshVoice();
    return true;
  };
  const optional = (value: string) => value.trim() || null;

  const models = voice?.models ?? [];
  const busy = installing;

  const cleanupMode: CleanupMode =
    voice?.cleanupMode === "clean" || voice?.cleanupMode === "polish" || voice?.cleanupMode === "off"
      ? voice.cleanupMode
      : settings?.voice.cleanupMode === "clean" || settings?.voice.cleanupMode === "polish" || settings?.voice.cleanupMode === "off"
        ? settings.voice.cleanupMode
        : settings?.voice.cleanupUrl
          ? "clean"
          : "off";
  const cleanupProvider: CleanupProvider =
    voice?.cleanupProvider === "local" || voice?.cleanupProvider === "endpoint"
      ? voice.cleanupProvider
      : settings?.voice.cleanupProvider === "local" || settings?.voice.cleanupProvider === "endpoint"
        ? settings.voice.cleanupProvider
        : settings?.voice.cleanupUrl
          ? "endpoint"
          : "local";

  return (
    <section className="flex flex-col gap-6">
      <div>
        <SectionTitle title={t("settings.voice")} action={voice?.mode === "endpoint" ? <Badge variant="info">{t("voice.endpointActive")}</Badge> : undefined} />
        <SubTitle first>{t("voice.models")}</SubTitle>
        <Group>
          {voice ? (
            <Row
              label={t("voice.acceleration")}
              hint={
                voice.acceleratorWarning ? (
                  <span className="text-warning-foreground">{voice.acceleratorWarning}</span>
                ) : (
                  t("voice.accelerationHint")
                )
              }
            >
              <Badge
                variant={
                  voice.acceleratorWarning
                    ? "warning"
                    : voice.acceleratorVerified && voice.accelerator !== "cpu"
                      ? "success"
                      : voice.accelerator !== "cpu"
                        ? "info"
                        : "secondary"
                }
              >
                {t(voice.acceleratorVerified ? "voice.accelerationActive" : "voice.accelerationDetected", {
                  backend: voice.acceleratorLabel,
                })}
              </Badge>
            </Row>
          ) : null}
          {voice && voice.mode === "local" && voice.installed && !voice.vadInstalled ? (
            <Row
              label={
                <span className="flex flex-wrap items-center gap-2">
                  <span>{t("voice.vadMissing")}</span>
                  <Badge variant="warning">{t("voice.notInstalled")}</Badge>
                </span>
              }
              hint={t("voice.vadMissingHint")}
            >
              <Button
                size="sm"
                variant="outline"
                disabled={busy || voice.supported === false}
                onClick={() => {
                  setPendingModel(voice.activeModelId);
                  void actions.installVoice(voice.activeModelId).finally(() => setPendingModel(null));
                }}
              >
                <DownloadIcon />
                {voice.downloadBytes > 0
                  ? t("voice.installVad", { size: formatVoiceSize(voice.downloadBytes) })
                  : t("voice.download")}
              </Button>
            </Row>
          ) : null}
          {models.length === 0 ? (
            <Row label={<span className="text-muted-foreground">{voice ? voice.modelName : t("common.loading")}</span>} />
          ) : null}
          {models.map((model) => {
            const pending = installingAsr && (pendingModel ?? voice?.activeModelId) === model.id;
            const partial = !model.installed && model.installedBytes > 0;
            const desc = voiceModelDescription(t, model);
            const hint = model.installed
              ? `${desc} · ${t("voice.diskUsage", { size: formatVoiceSize(model.installedBytes) })}`
              : partial
                ? [desc, t("voice.incompleteHint", { size: formatVoiceSize(model.installedBytes) }), model.downloadBytes > 0 ? formatVoiceSize(model.downloadBytes) : ""]
                    .filter(Boolean)
                    .join(" · ")
                : model.downloadBytes > 0
                  ? `${desc} · ${formatVoiceSize(model.downloadBytes)}`
                  : desc;
            return (
              <Row
                key={model.id}
                label={
                  <span className="flex flex-wrap items-center gap-2">
                    <span>{voiceModelLabel(t, model)}</span>
                    {model.installed && model.active ? (
                      <Badge variant="success">{t("voice.active")}</Badge>
                    ) : model.installed ? (
                      <Badge variant="secondary">{t("voice.installed")}</Badge>
                    ) : partial ? (
                      <Badge variant="warning">{t("voice.incomplete")}</Badge>
                    ) : (
                      <Badge variant="outline">{t("voice.notInstalled")}</Badge>
                    )}
                  </span>
                }
                hint={hint}
              >
                {pending ? (
                  <Button size="sm" disabled>
                    <Spinner className="size-3.5" />
                    {percent}%
                  </Button>
                ) : model.installed ? (
                  <>
                    {model.active ? null : (
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => void actions.useVoiceModel(model.id)}>
                        {t("voice.use")}
                      </Button>
                    )}
                    <Button size="sm" variant="destructive-outline" disabled={busy} onClick={() => void actions.uninstallVoice(model.id)}>
                      <Trash2Icon />
                      {t("voice.uninstall")}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant={model.active ? "default" : "outline"}
                      disabled={busy || voice?.supported === false}
                      onClick={() => {
                        setPendingModel(model.id);
                        void actions.installVoice(model.id).finally(() => setPendingModel(null));
                      }}
                    >
                      <DownloadIcon />
                      {t("voice.download")}
                    </Button>
                    {partial ? (
                      <Button size="sm" variant="destructive-outline" disabled={busy} onClick={() => void actions.uninstallVoice(model.id)}>
                        <Trash2Icon />
                        {t("voice.uninstall")}
                      </Button>
                    ) : null}
                  </>
                )}
              </Row>
            );
          })}
          {installingAsr ? (
            <VoiceProgressBar
              stage={progress?.stage}
              downloadedBytes={progress?.downloadedBytes ?? 0}
              totalBytes={progress?.totalBytes ?? 0}
              percent={percent}
            />
          ) : null}
          {voice?.error ? <div className="px-4 py-2.5 text-xs text-destructive-foreground">{voice.error}</div> : null}
        </Group>
      </div>
      <div>
        <SubTitle first>{t("voice.recognition")}</SubTitle>
        <Group>
          {voice?.languageHint ? (
            <Row label={t("voice.language")} labelId="voice-language">
              <VoiceLanguageSelect value={settings?.voice.language ?? null} disabled={!editable} onChange={(language) => void saveVoice({ language })} />
            </Row>
          ) : null}
          <Row label={t("voice.developerTerms")} hint={t("voice.developerTermsHint")}>
            <Switch
              checked={settings?.voice.developerTerms ?? true}
              disabled={!editable}
              aria-label={t("voice.developerTerms")}
              onCheckedChange={(developerTerms) => void saveVoice({ developerTerms })}
            />
          </Row>
          <Row label={t("voice.removeFillers")} hint={t("voice.removeFillersHint")}>
            <Switch
              checked={settings?.voice.removeFillers ?? false}
              disabled={!editable}
              aria-label={t("voice.removeFillers")}
              onCheckedChange={(removeFillers) => void saveVoice({ removeFillers })}
            />
          </Row>
        </Group>
      </div>
      <div>
        <SubTitle first>{t("voice.terms")}</SubTitle>
        <Group>
          <Field hint={t("voice.termsHint")}>
            <CommitText
              multiline
              rows={5}
              label={t("voice.terms")}
              value={(settings?.voice.terms ?? []).join("\n")}
              disabled={!editable}
              placeholder={"Tailscale\n克劳德 = Claude"}
              onCommit={(text) => saveVoice({ terms: text.split("\n").map((line) => line.trim()).filter(Boolean) })}
            />
          </Field>
        </Group>
      </div>
      <div>
        <SubTitle first>{t("voice.cleanup")}</SubTitle>
        <Group>
          <Row label={t("voice.cleanupMode")} hint={t(`voice.cleanupMode.${cleanupMode}.hint`)}>
            <Segmented
              label={t("voice.cleanupMode")}
              value={cleanupMode}
              disabled={!editable}
              options={[
                { value: "off", label: t("voice.cleanupMode.off") },
                { value: "clean", label: t("voice.cleanupMode.clean") },
                { value: "polish", label: t("voice.cleanupMode.polish") },
              ]}
              onChange={(next) => void saveVoice(next === "off" ? { cleanupMode: "off" } : { cleanupMode: next, cleanupProvider })}
            />
          </Row>
          {cleanupMode !== "off" ? (
            <>
              <Row label={t("voice.cleanupProvider")}>
                <Segmented
                  label={t("voice.cleanupProvider")}
                  value={cleanupProvider}
                  disabled={!editable}
                  options={[
                    { value: "local", label: t("voice.cleanupProvider.local") },
                    { value: "endpoint", label: t("voice.cleanupProvider.endpoint") },
                  ]}
                  onChange={(next) => void saveVoice({ cleanupProvider: next })}
                />
              </Row>
              {cleanupProvider === "local" ? (
                <>
                  <Row
                    label={
                      <span className="flex flex-wrap items-center gap-2">
                        <span>{voice?.cleanupModelName ?? "Qwen3-4B Instruct (Q4_K_M)"}</span>
                        {voice?.cleanupInstalled ? (
                          <Badge variant="success">{t("voice.installed")}</Badge>
                        ) : voice && voice.cleanupInstalledBytes > 0 ? (
                          <Badge variant="warning">{t("voice.incomplete")}</Badge>
                        ) : (
                          <Badge variant="outline">{t("voice.notInstalled")}</Badge>
                        )}
                      </span>
                    }
                    hint={
                      voice?.cleanupSupported === false ? (
                        <span className="text-warning-foreground">{t("voice.cleanupLocalUnsupported")}</span>
                      ) : voice?.cleanupInstalled ? (
                        `${t("voice.cleanupLocalDesc")} · ${t("voice.diskUsage", { size: formatVoiceSize(voice.cleanupInstalledBytes) })}`
                      ) : voice && voice.cleanupInstalledBytes > 0 ? (
                        [
                          t("voice.cleanupLocalDesc"),
                          t("voice.incompleteHint", { size: formatVoiceSize(voice.cleanupInstalledBytes) }),
                          voice.cleanupDownloadBytes > 0 ? formatVoiceSize(voice.cleanupDownloadBytes) : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")
                      ) : voice?.cleanupDownloadBytes ? (
                        `${t("voice.cleanupLocalDesc")} · ${formatVoiceSize(voice.cleanupDownloadBytes)}`
                      ) : (
                        t("voice.cleanupLocalDesc")
                      )
                    }
                  >
                    {installingCleanup ? (
                      <Button size="sm" disabled>
                        <Spinner className="size-3.5" />
                        {percent}%
                      </Button>
                    ) : voice?.cleanupInstalled ? (
                      <Button
                        size="sm"
                        variant="destructive-outline"
                        disabled={busy}
                        onClick={() => void actions.uninstallVoice(CLEANUP_MODEL_ID)}
                      >
                        <Trash2Icon />
                        {t("voice.uninstall")}
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          variant="default"
                          disabled={busy || voice?.cleanupSupported === false}
                          onClick={() => {
                            setPendingModel(CLEANUP_MODEL_ID);
                            void actions.installVoice(CLEANUP_MODEL_ID).finally(() => setPendingModel(null));
                          }}
                        >
                          <DownloadIcon />
                          {t("voice.download")}
                        </Button>
                        {voice && voice.cleanupInstalledBytes > 0 ? (
                          <Button
                            size="sm"
                            variant="destructive-outline"
                            disabled={busy}
                            onClick={() => void actions.uninstallVoice(CLEANUP_MODEL_ID)}
                          >
                            <Trash2Icon />
                            {t("voice.uninstall")}
                          </Button>
                        ) : null}
                      </>
                    )}
                  </Row>
                  {installingCleanup ? (
                    <VoiceProgressBar
                      stage={progress?.stage}
                      downloadedBytes={progress?.downloadedBytes ?? 0}
                      totalBytes={progress?.totalBytes ?? 0}
                      percent={percent}
                    />
                  ) : null}
                </>
              ) : (
                <>
                  <Field label={t("voice.cleanupUrl")} hint={t("voice.cleanupUrlHint")}>
                    <CommitText
                      label={t("voice.cleanupUrl")}
                      value={settings?.voice.cleanupUrl ?? ""}
                      disabled={!editable}
                      placeholder="http://127.0.0.1:11434/v1/chat/completions"
                      onCommit={(value) => saveVoice({ cleanupUrl: optional(value) })}
                    />
                  </Field>
                  <Field label={t("voice.modelName")}>
                    <CommitText
                      label={t("voice.modelName")}
                      value={settings?.voice.cleanupModel ?? ""}
                      disabled={!editable}
                      placeholder="qwen3:4b"
                      onCommit={(value) => saveVoice({ cleanupModel: optional(value) })}
                    />
                  </Field>
                </>
              )}
              <Field label={t("voice.cleanupInstructions")}>
                <CommitText
                  multiline
                  rows={2}
                  label={t("voice.cleanupInstructions")}
                  prose
                  value={settings?.voice.cleanupInstructions ?? ""}
                  disabled={!editable}
                  placeholder={t("voice.cleanupInstructionsPlaceholder")}
                  onCommit={(value) => saveVoice({ cleanupInstructions: optional(value) })}
                />
              </Field>
            </>
          ) : null}
        </Group>
      </div>
      <div>
        <SubTitle first>{t("voice.endpointSection")}</SubTitle>
        <Group>
          <Field label={t("voice.endpointUrl")} hint={t("voice.endpointUrlHint")}>
            <CommitText
              label={t("voice.endpointUrl")}
              value={settings?.voice.endpointUrl ?? ""}
              disabled={!editable}
              placeholder="http://127.0.0.1:8080/v1/audio/transcriptions"
              onCommit={(value) => saveVoice({ endpointUrl: optional(value) })}
            />
          </Field>
          <Field label={t("voice.modelName")}>
            <CommitText
              label={t("voice.modelName")}
              value={settings?.voice.endpointModel ?? ""}
              disabled={!editable}
              placeholder="whisper-1"
              onCommit={(value) => saveVoice({ endpointModel: optional(value) })}
            />
          </Field>
        </Group>
      </div>
    </section>
  );
}

const VOICE_LANGUAGES = ["zh", "en", "ja", "ko", "yue"] as const;
const VOICE_LANGUAGE_NAMES: Record<(typeof VOICE_LANGUAGES)[number], string> = {
  zh: "中文",
  en: "English",
  ja: "日本語",
  ko: "한국어",
  yue: "粵語",
};

function VoiceLanguageSelect({ value, disabled, onChange }: { value: string | null; disabled: boolean; onChange: (value: string | null) => void }) {
  const t = useT();
  const current = (VOICE_LANGUAGES as readonly string[]).includes(value ?? "") ? (value as (typeof VOICE_LANGUAGES)[number]) : null;
  return (
    <Menu>
      <MenuTrigger disabled={disabled} aria-labelledby="voice-language" render={<Button size="sm" variant="outline" className="min-w-32 justify-between" />}>
        <span className="truncate">{current ? VOICE_LANGUAGE_NAMES[current] : t("voice.languageAuto")}</span>
        <ChevronDownIcon className="size-3.5 opacity-70" />
      </MenuTrigger>
      <MenuPopup align="end" className="w-40">
        <MenuRadioGroup value={current ?? "auto"} onValueChange={(next: string) => onChange(next === "auto" ? null : next)}>
          <MenuRadioItem value="auto">{t("voice.languageAuto")}</MenuRadioItem>
          {VOICE_LANGUAGES.map((id) => (
            <MenuRadioItem key={id} value={id}>
              {VOICE_LANGUAGE_NAMES[id]}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function Field({ label, hint, children }: { label?: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 px-4 py-3">
      {label ? <Label>{label}</Label> : null}
      {children}
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

/** A text setting that saves when it loses focus and reverts to the last saved value if rejected. */
function CommitText({
  label,
  value,
  disabled,
  placeholder,
  multiline,
  prose,
  rows,
  onCommit,
}: {
  label: string;
  value: string;
  disabled: boolean;
  placeholder: string;
  multiline?: boolean;
  prose?: boolean;
  rows?: number;
  onCommit: (value: string) => Promise<boolean> | boolean | void;
}) {
  const [draft, setDraft] = useState(value);
  const focusedRef = useRef(false);
  const draftRef = useRef(value);
  const latestValueRef = useRef(value);
  latestValueRef.current = value;

  useEffect(() => {
    if (!focusedRef.current) {
      draftRef.current = value;
      setDraft(value);
    }
  }, [value]);

  const commit = () => {
    focusedRef.current = false;
    const submitted = draftRef.current;
    if (submitted === latestValueRef.current) return;
    void Promise.resolve(onCommit(submitted)).then((saved) => {
      if (saved === false && !focusedRef.current && draftRef.current === submitted) {
        draftRef.current = latestValueRef.current;
        setDraft(latestValueRef.current);
      }
    });
  };
  const shared = {
    value: draft,
    disabled,
    placeholder,
    "aria-label": label,
    onFocus: () => {
      focusedRef.current = true;
    },
    onBlur: commit,
    className: prose ? undefined : "font-mono text-xs sm:text-xs",
  };
  const updateDraft = (next: string) => {
    draftRef.current = next;
    setDraft(next);
  };
  return multiline ? (
    <Textarea {...shared} rows={rows} onChange={(event) => updateDraft(event.target.value)} />
  ) : (
    <Input {...shared} onChange={(event) => updateDraft(event.target.value)} onKeyDown={(event) => event.key === "Enter" && !event.nativeEvent.isComposing && event.currentTarget.blur()} />
  );
}

function CommitMessageAgentSetting() {
  const t = useT();
  const { settings, update } = useSettings();
  const agents = useStore((s) => s.agents);
  const [saving, setSaving] = useState(false);
  const capable = agents.filter(
    (agent) => agent.installed && settings?.agents[agent.id]?.enabled === true && agent.capabilities.commitMessage,
  );
  const selected = settings?.commitMessageAgent ?? null;
  const selectedAgent = selected ? agents.find((agent) => agent.id === selected) : undefined;
  const selectedLabel = selected
    ? selectedAgent?.name ?? selected
    : t("settings.commitMessageAgentFollow");
  return (
    <Row
      label={t("settings.commitMessageAgent")}
      hint={capable.length ? t("settings.commitMessageAgentHint") : t("settings.commitMessageAgentNone")}
    >
      <Menu>
        <MenuTrigger
          disabled={!settings || saving}
          render={<Button size="sm" variant="outline" className="min-w-40 justify-between" />}
        >
          <span className="truncate">{selectedLabel}</span>
          <ChevronDownIcon className="size-3.5 opacity-70" />
        </MenuTrigger>
        <MenuPopup align="end" className="w-56">
          <MenuRadioGroup
            value={selected ?? "__follow__"}
            onValueChange={(next: string) => {
              setSaving(true);
              void update({ commitMessageAgent: next === "__follow__" ? null : next }).finally(() => setSaving(false));
            }}
          >
            <MenuRadioItem value="__follow__">{t("settings.commitMessageAgentFollow")}</MenuRadioItem>
            {capable.map((agent) => (
              <MenuRadioItem key={agent.id} value={agent.id}>
                {agent.name}
              </MenuRadioItem>
            ))}
            {selected && !capable.some((agent) => agent.id === selected) ? (
              <MenuRadioItem value={selected} disabled>
                {selectedLabel}
              </MenuRadioItem>
            ) : null}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </Row>
  );
}

/** Off by default: each title is a model request on the user's account that the user did not type. */
function AutoTitleSetting() {
  const t = useT();
  const { settings, update } = useSettings();
  const local = useIsLocalDesktop();
  const agents = useStore((s) => s.agents);
  const [saving, setSaving] = useState(false);
  const capable = agents
    .filter((agent) => agent.installed && agent.capabilities.sessionManagement.autoTitle)
    .map((agent) => agent.name);
  const label = capable.length ? t("settings.autoTitleFor", { agents: capable.join(", ") }) : t("settings.autoTitle");
  return (
    <Row
      label={label}
      hint={capable.length ? t("settings.autoTitleHint", { agents: capable.join(", ") }) : t("settings.autoTitleNone")}
    >
      <Switch
        aria-label={label}
        checked={settings?.autoTitle ?? false}
        disabled={!settings || saving || !local || (!capable.length && !settings.autoTitle)}
        onCheckedChange={(autoTitle) => {
          setSaving(true);
          void update({ autoTitle }).finally(() => setSaving(false));
        }}
      />
    </Row>
  );
}

function CloseToTraySetting() {
  const t = useT();
  const { settings, update } = useSettings();
  const [saving, setSaving] = useState(false);
  const label = t("settings.keepRunning");
  return (
    <Row label={label} hint={t("settings.keepRunningHint")}>
      <Switch
        aria-label={label}
        checked={settings?.closeToTray ?? false}
        disabled={!settings || saving}
        onCheckedChange={(closeToTray) => {
          setSaving(true);
          void update({ closeToTray }).finally(() => setSaving(false));
        }}
      />
    </Row>
  );
}

function RemoteResumeSetting({ onSaved }: { onSaved: () => void }) {
  const t = useT();
  const { settings, update } = useSettings();
  const [saving, setSaving] = useState(false);
  const label = t("settings.remoteResume");
  return (
    <Row
      label={label}
      hint={t("settings.remoteResumeHint")}
    >
      <Switch
        aria-label={label}
        checked={settings?.remoteResume ?? false}
        disabled={!settings || saving}
        onCheckedChange={(remoteResume) => {
          setSaving(true);
          void update({ remoteResume }).then(onSaved).finally(() => setSaving(false));
        }}
      />
    </Row>
  );
}

/** The system's login items are the only record; Lunee keeps no copy of this choice. */
function LaunchAtLoginSetting() {
  const t = useT();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    void getLaunchAtLogin().then(setEnabled);
  }, []);
  if (enabled === null) return null;
  const label = t("settings.launchAtLogin");
  return (
    <Row label={label} hint={t("settings.launchAtLoginHint")}>
      <Switch
        aria-label={label}
        checked={enabled}
        disabled={saving}
        onCheckedChange={(next) => {
          setSaving(true);
          setLaunchAtLogin(next)
            .then(setEnabled)
            .catch((error) => toast.error(errorMessage(error)))
            .finally(() => setSaving(false));
        }}
      />
    </Row>
  );
}

const LEGACY_HOST_KEY = "lunee:host-origins";

function HostConnection() {
  const t = useT();
  const recentHosts = usePrefs((s) => s.recentHosts);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(LEGACY_HOST_KEY);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const entry of parsed.reverse()) {
          if (typeof entry === "string") addRecentHost(entry);
        }
      }
      localStorage.removeItem(LEGACY_HOST_KEY);
    } catch {
      // Ignore unavailable or malformed legacy storage.
    }
  }, []);

  const connect = async (rawAddress = draft) => {
    if (busy) return;
    setBusy(true);
    try {
      const trimmed = rawAddress.trim();
      let url: URL;
      try {
        url = new URL(trimmed);
      } catch {
        throw new Error(t("settings.hostInvalid"));
      }
      if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.href !== `${url.origin}/`) {
        throw new Error(t("settings.hostInvalid"));
      }
      addRecentHost(url.origin);
      void syncDesktopHosts([url.origin, ...recentHosts.filter((item) => item !== url.origin)]);
      await switchToRemoteHost(url.origin);
      setDraft(url.origin);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <SectionTitle title={t("settings.otherHost")} />
      <Group>
        <form
          className="grid gap-3 px-4 py-3"
          onSubmit={(event) => {
            event.preventDefault();
            void connect();
          }}
        >
          <p className="text-xs text-muted-foreground">{t("settings.hostHint")}</p>
          <div className="flex items-center gap-2">
            <Input
              className="min-w-0 flex-1"
              aria-label={t("settings.remoteProxyUrl")}
              type="url"
              autoCapitalize="none"
              spellCheck={false}
              disabled={busy}
              placeholder="https://host.example"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Button type="submit" size="sm" variant="outline" disabled={!draft.trim() || busy}>
              {t("settings.connectHost")}
            </Button>
          </div>
        </form>
        {recentHosts.map((host) => (
          <Row
            key={host}
            label={<span className="break-all font-mono text-xs">{host}</span>}
          >
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void connect(host)}>
              {t("settings.connectHost")}
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("composer.removeAttachment")}
              disabled={busy}
              onClick={() => {
                const next = recentHosts.filter((item) => item !== host);
                removeRecentHost(host);
                void syncDesktopHosts(next);
              }}
            >
              <XIcon className="size-3.5" />
            </Button>
          </Row>
        ))}
      </Group>
    </div>
  );
}

function RemoteSection() {
  const t = useT();
  const remote = useStore((s) => s.remote);
  const remoteClient = useStore((s) => s.app?.remoteClient ?? false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [externalUrl, setExternalUrl] = useState("");
  const [selectedLanAddress, setSelectedLanAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestedPairing = useRef(false);
  const statusSeq = useRef(0);
  const busyCount = useRef(0);
  const focusRefreshInFlight = useRef(false);
  const lastFocusRefreshAt = useRef(0);
  const now = useNow(1000);

  const beginAction = () => {
    busyCount.current += 1;
    setBusy(true);
  };
  const endAction = () => {
    busyCount.current = Math.max(0, busyCount.current - 1);
    if (busyCount.current === 0) setBusy(false);
  };

  const refresh = () => {
    const seq = ++statusSeq.current;
    setError(null);
    beginAction();
    client()
      .request("remote.status", {})
      .then((status) => {
        if (seq === statusSeq.current) useStore.setState({ remote: status });
      })
      .catch((failure) => {
        if (seq === statusSeq.current) setError(errorMessage(failure));
      })
      .finally(endAction);
  };
  useEffect(refresh, []);

  const set = (params: RemoteSetParams) => {
    const seq = ++statusSeq.current;
    setError(null);
    beginAction();
    client()
      .request("remote.set", params)
      .then((status) => {
        if (seq !== statusSeq.current) return;
        useStore.setState({ remote: status });
        if (!status.enabled) setPairing(null);
      })
      .catch((failure) => {
        if (seq === statusSeq.current) setError(errorMessage(failure));
      })
      .finally(endAction);
  };

  const createPairing = () => {
    setError(null);
    beginAction();
    client()
      .request("remote.createPairing", {})
      .then((result) => {
        useStore.setState((state) => ({
          remote: state.remote && { ...state.remote, pairingExpiresAt: result.expiresAt },
        }));
        setPairing(result);
      })
      .catch((failure) => setError(errorMessage(failure)))
      .finally(endAction);
  };

  const address = remote?.externalUrl ?? remote?.tailscale.serveUrl ?? remote?.lanUrl;
  const lanInterfaces = remote?.lanInterfaces ?? [];
  const selectedLan = lanInterfaces.find((iface) => iface.address === selectedLanAddress) ?? lanInterfaces[0] ?? null;
  const tailscaleSetup = !!remote && !remoteClient && !address && !tailscaleReady(remote.tailscale);
  const autoRefreshOnFocus = !!remote && !remoteClient && !address;
  useEffect(() => {
    if (!autoRefreshOnFocus) return;
    const recheck = () => {
      const nowMs = Date.now();
      if (busyCount.current > 0 || focusRefreshInFlight.current || nowMs - lastFocusRefreshAt.current < 3000) return;
      focusRefreshInFlight.current = true;
      lastFocusRefreshAt.current = nowMs;
      const seq = ++statusSeq.current;
      void client()
        .request("remote.status", {})
        .then((status) => {
          if (seq === statusSeq.current) useStore.setState({ remote: status });
        })
        .catch(() => undefined)
        .finally(() => {
          focusRefreshInFlight.current = false;
        });
    };
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, [autoRefreshOnFocus]);
  useEffect(() => {
    if (address && !remoteClient && !requestedPairing.current && new URLSearchParams(location.search).get("pairing") === "1") {
      requestedPairing.current = true;
      createPairing();
    }
  }, [address, remoteClient]);

  if (!remote) return error ? (
    <div className="flex items-center justify-between gap-3">
      <p role="alert" className="text-sm text-destructive-foreground">{error}</p>
      <Button size="sm" variant="outline" onClick={refresh}>{t("common.retry")}</Button>
    </div>
  ) : <Spinner className="mx-auto my-10 block text-muted-foreground" />;
  const tailscale = remote.tailscale;
  const visiblePairing = pairing && pairing.expiresAt === remote.pairingExpiresAt ? pairing : null;
  return (
    <section className="flex flex-col gap-6">
      <div>
        <SectionTitle title={t("settings.remote")} />
        {error ? <p role="alert" className="mb-3 rounded-lg border border-destructive/30 bg-error-surface px-3 py-2 text-sm text-destructive-foreground">{error}</p> : null}
        <Group>
          {remote.enabled ? <Row
            label={t("settings.remoteActive")}
            hint={address ? <>
              <span className="break-all font-mono">{address}</span>
              {remote.lanUrl ? <span className="mt-0.5 block text-warning-foreground">{t("settings.lanActiveHint")}</span> : null}
            </> : t("settings.tailscaleStopped")}
          >
            <Button size="sm" variant="outline" disabled={busy} onClick={() => set({ enabled: false, tailscaleServe: false, lan: false })}>
              {t("settings.remoteStop")}
            </Button>
          </Row> : null}
          {remote.restoring ? <Row
            label={t("settings.remoteRestoring")}
            hint={<>
              {t("settings.remoteRestoringHint")}
              {remote.resumeError ? <span role="status" className="mt-0.5 block text-warning-foreground">{t("settings.remoteRestoringError", { error: remote.resumeError })}</span> : null}
            </>}
          >
            <Button size="sm" variant="outline" disabled={busy} onClick={() => set({ enabled: false, tailscaleServe: false, lan: false })}>
              {t("settings.remoteStop")}
            </Button>
          </Row> : null}
          {!address ? <Row
            label={t("settings.tailscale")}
            hint={t("settings.remoteEnableHint")}
          >
            <Badge variant={!tailscale.installed ? "error" : tailscale.running ? "success" : "warning"}>
              {!tailscale.installed ? t("settings.tailscaleMissing") : tailscale.running ? t("settings.tailscaleRunning") : t("settings.tailscaleStopped")}
            </Badge>
            {tailscale.running ? <Button size="sm" variant="outline" disabled={busy} onClick={() => set({ enabled: true, tailscaleServe: true, lan: false })}>
              {t("settings.tailscaleServe")}
            </Button> : <Button size="sm" variant="outline" disabled={busy} onClick={refresh}>
              {t("settings.remoteRefresh")}
            </Button>}
          </Row> : null}
          {tailscaleSetup ? <TailscaleSetup tailscale={tailscale} /> : null}
          {!address ? <Row label={t("settings.lan")} hint={t("settings.lanHint")}>
            <div className="flex max-w-full flex-wrap items-center justify-end gap-2">
              {lanInterfaces.length > 1 && selectedLan ? (
                <LanInterfaceSelect
                  interfaces={lanInterfaces}
                  selected={selectedLan}
                  disabled={busy}
                  onChange={setSelectedLanAddress}
                />
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  set({
                    enabled: true,
                    tailscaleServe: false,
                    lan: true,
                    ...(selectedLan ? { lanAddress: selectedLan.address } : {}),
                  })
                }
              >
                {t("settings.remoteStart")}
              </Button>
            </div>
          </Row> : null}
          {!address ? <form className="grid gap-3 px-4 py-3" onSubmit={(event) => {
            event.preventDefault();
            if (!busy && externalUrl.trim()) set({ enabled: true, tailscaleServe: false, lan: false, externalUrl: externalUrl.trim() });
          }}>
            <div>
              <Label htmlFor="remote-proxy-url">{t("settings.remoteProxy")}</Label>
              <p id="remote-proxy-target" className="mt-0.5 text-xs text-muted-foreground">
                {t("settings.remoteProxyTarget", { target: `http://127.0.0.1:${remote.port}` })}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Input
                id="remote-proxy-url"
                type="url"
                aria-label={t("settings.remoteProxyUrl")}
                aria-describedby="remote-proxy-target"
                placeholder="https://lunee.example.com"
                autoCapitalize="none"
                spellCheck={false}
                disabled={busy}
                value={externalUrl}
                onChange={(event) => setExternalUrl(event.target.value)}
              />
              <Button size="sm" variant="outline" type="submit" disabled={busy || !externalUrl.trim()}>
                {t("settings.remoteStart")}
              </Button>
            </div>
          </form> : null}
        </Group>
        <Group className="mt-4">
          <RemoteResumeSetting onSaved={refresh} />
        </Group>
      </div>

      {address ? <div>
        <SectionTitle
          title={t("settings.pairDevice")}
          action={
            <Button size="sm" variant="outline" disabled={busy} onClick={() => createPairing()}>
              <SmartphoneIcon />
              {visiblePairing ? t("settings.newCode") : t("settings.pairDevice")}
            </Button>
          }
        />
        <p className="mb-3 text-xs text-warning-foreground">
          {t("settings.pairScope")}
          {address.startsWith("https://") ? null : ` ${t("settings.pairScopeLan")}`}
        </p>
        {visiblePairing ? (
          <Group>
            <div className="flex flex-col items-center gap-5 px-4 py-5 sm:flex-row sm:items-start">
              {visiblePairing.expiresAt > now ? <>
                {visiblePairing.url ? <QrCodeSvg value={visiblePairing.url} size={148} margin={4} /> : null}
                <div className="flex min-w-0 flex-col items-center gap-2 sm:items-start">
                  <div className="break-all font-mono text-3xl font-semibold tracking-[0.2em] tabular-nums">
                    {visiblePairing.code}
                  </div>
                  <p className="text-center text-xs text-muted-foreground sm:text-left">
                    {t("settings.pairHint", { time: countdown(visiblePairing.expiresAt - now) })}
                  </p>
                  {visiblePairing.url ? <Button size="sm" variant="outline" onClick={() => {
                    void copyText(visiblePairing.url!).then((ok) => ok && toast.success(t("common.copied")));
                  }}>{t("settings.remoteCopyLink")}</Button> : null}
                </div>
              </> : <p className="text-sm text-muted-foreground">{t("settings.pairExpired")}</p>}
            </div>
            {address.startsWith("https://") ? (
              <div className="px-4 py-2.5 text-xs text-muted-foreground">{t("settings.mobileHint")}</div>
            ) : null}
          </Group>
        ) : address.startsWith("https://") ? (
          <p className="text-xs text-muted-foreground">{t("settings.mobileHint")}</p>
        ) : null}
      </div> : null}

      <div>
        <SectionTitle title={t("settings.devices")} />
        <Group>
          {remote.devices.length === 0 ? <Row label={<span className="text-muted-foreground">{t("settings.noDevices")}</span>} /> : null}
          {remote.devices.map((device) => (
            <Row
              key={device.id}
              label={
                <span className="flex items-center gap-2">
                  <SmartphoneIcon className="size-4 text-muted-foreground" />
                  {device.name}
                  {device.current ? <Badge variant="info">{t("settings.thisDevice")}</Badge> : null}
                </span>
              }
              hint={device.lastSeenAt ? t("settings.lastSeen", { time: relativeTime(device.lastSeenAt, t) }) : t("settings.neverSeen")}
            >
              <Button
                size="xs"
                variant="destructive-outline"
                onClick={() =>
                  void client()
                    .request("remote.revokeDevice", { deviceId: device.id })
                    .then((status) => useStore.setState({ remote: status }))
                    .catch((error) => toast.error(errorMessage(error)))
                }
              >
                {t("settings.revoke")}
              </Button>
            </Row>
          ))}
        </Group>
      </div>
      {!remoteClient && canOpenRemoteHost() ? <HostConnection /> : null}
    </section>
  );
}

function LanInterfaceSelect({
  interfaces,
  selected,
  disabled,
  onChange,
}: {
  interfaces: LanInterface[];
  selected: LanInterface;
  disabled: boolean;
  onChange: (address: string) => void;
}) {
  const t = useT();
  return (
    <Menu>
      <MenuTrigger
        disabled={disabled}
        aria-label={t("settings.lanInterface")}
        render={<Button size="sm" variant="outline" className="max-w-[13rem] justify-between" />}
      >
        <span className="truncate font-mono text-xs">
          {selected.name} · {selected.address}
        </span>
        <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
      </MenuTrigger>
      <MenuPopup align="end" className="w-64">
        <MenuRadioGroup value={selected.address} onValueChange={onChange}>
          {interfaces.map((iface) => (
            <MenuRadioItem key={iface.address} value={iface.address}>
              <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
                <span className="truncate">{iface.name}</span>
                <span className="shrink-0 font-mono text-xs text-muted-foreground">{iface.address}</span>
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function tailscaleReady(tailscale: TailscaleStatus) {
  return tailscale.installed && tailscale.running && tailscale.httpsReady;
}

/** First-run checklist; Lunee can see whether the first two steps are done. */
function TailscaleSetup({ tailscale }: { tailscale: TailscaleStatus }) {
  const t = useT();
  const steps = [
    {
      done: tailscale.installed && tailscale.running,
      text: t("settings.tailscaleStepInstall"),
      link: { href: "https://tailscale.com/download", label: t("settings.tailscaleDownload") },
    },
    {
      done: tailscale.httpsReady,
      text: t("settings.tailscaleStepHttps"),
      link: { href: "https://login.tailscale.com/admin/dns", label: t("settings.tailscaleDnsSettings") },
    },
    {
      done: false,
      text: t("settings.tailscaleStepServe", { serve: t("settings.tailscaleServe"), pair: t("settings.pairDevice") }),
    },
  ];
  return (
    <div className="grid gap-2 px-4 py-3 text-xs text-muted-foreground">
      <ol className="grid gap-2">
        {steps.map((step, index) => (
          <li key={index} className="flex items-start gap-2">
            {step.done ? (
              <CircleCheckIcon role="img" aria-label={t("settings.tailscaleStepDone")} className="mt-px size-3.5 shrink-0 text-success" />
            ) : (
              <span aria-hidden className="mt-px flex size-3.5 shrink-0 items-center justify-center rounded-full border border-border text-[0.5625rem] font-medium tabular-nums">
                {index + 1}
              </span>
            )}
            <span className="min-w-0 text-pretty">
              {step.text}
              {step.link ? <>
                {" "}
                <a
                  href={step.link.href}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1 whitespace-nowrap text-foreground underline-offset-2 hover:underline"
                >
                  {step.link.label}
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </a>
              </> : null}
            </span>
          </li>
        ))}
      </ol>
      {tailscale.running && !tailscale.httpsReady ? (
        <p className="text-pretty text-muted-foreground/90">{t("settings.tailscaleIpHint")}</p>
      ) : null}
    </div>
  );
}

const PRESET_DAYS = [7, 14, 30, 0];

function ActivityWindow() {
  const t = useT();
  const days = usePrefs((s) => s.sidebarActivityDays);
  const [custom, setCustom] = useState(!PRESET_DAYS.includes(days));
  const [draft, setDraft] = useState(String(days));
  useEffect(() => setDraft(String(days)), [days]);
  const commit = () => {
    const value = Math.round(Number(draft));
    if (Number.isFinite(value) && value > 0 && value !== days) setSidebarActivityDays(Math.min(value, 3650));
    else setDraft(String(days));
  };
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {custom ? (
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <Input
            type="number"
            min={1}
            max={3650}
            value={draft}
            aria-label={t("settings.activityCustomDays")}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => event.key === "Enter" && commit()}
            className="h-7 w-16 text-right tabular-nums sm:h-7"
          />
          {t("settings.activityDaysUnit")}
        </span>
      ) : null}
      <Segmented<string>
        value={custom ? "custom" : String(days)}
        onChange={(value) => {
          if (value === "custom") {
            setCustom(true);
            return;
          }
          setCustom(false);
          setSidebarActivityDays(Number(value));
        }}
        options={[
          { value: "7", label: t("settings.activityDays", { n: 7 }) },
          { value: "14", label: t("settings.activityDays", { n: 14 }) },
          { value: "30", label: t("settings.activityDays", { n: 30 }) },
          { value: "0", label: t("settings.activityAll") },
          { value: "custom", label: t("settings.activityCustom") },
        ]}
      />
    </div>
  );
}

const EDITORS = ["auto", "cursor", "code", "zed", "system"] as const;

function EditorSelect({ value, disabled, onChange }: { value: string | null; disabled: boolean; onChange: (value: string | null) => void }) {
  const t = useT();
  const current = value ?? "auto";
  const known = (EDITORS as readonly string[]).includes(current);
  const label = (id: string) => t(`settings.editor.${id as (typeof EDITORS)[number]}`);
  return (
    <Menu>
      <MenuTrigger disabled={disabled} render={<Button size="sm" variant="outline" className="min-w-32 justify-between" />}>
        <span className="truncate">{known ? label(current) : current}</span>
        <ChevronDownIcon className="size-3.5 opacity-70" />
      </MenuTrigger>
      <MenuPopup align="end" className="w-44">
        <MenuRadioGroup value={current} onValueChange={(next: string) => onChange(next === "auto" ? null : next)}>
          {EDITORS.map((id) => (
            <MenuRadioItem key={id} value={id}>
              {label(id)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function LanguageSelect({ value, labelledBy, onChange }: { value: LanguagePref; labelledBy: string; onChange: (value: LanguagePref) => void }) {
  const t = useT();
  const valueId = useId();
  const currentLabel = value === "system" ? t("settings.languageSystem") : LOCALE_LABELS[value];
  return (
    <Menu>
      <MenuTrigger aria-labelledby={`${labelledBy} ${valueId}`} render={<Button size="sm" variant="outline" className="min-w-36 justify-between" />}>
        <span id={valueId} lang={value === "system" ? undefined : htmlLangTag(value)} className="truncate">
          {currentLabel}
        </span>
        <ChevronDownIcon className="size-3.5 opacity-70" />
      </MenuTrigger>
      <MenuPopup align="end" className="w-44">
        <MenuRadioGroup value={value} onValueChange={(next: string) => onChange(next as LanguagePref)}>
          <MenuRadioItem value="system">{t("settings.languageSystem")}</MenuRadioItem>
          {LOCALES.map((code) => (
            <MenuRadioItem key={code} value={code} lang={htmlLangTag(code)}>
              {LOCALE_LABELS[code]}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function GeneralSection() {
  const t = useT();
  const languageLabelId = useId();
  const language = usePrefs((s) => s.language);
  const { settings, update } = useSettings();
  const remoteClient = useStore((s) => s.app?.remoteClient ?? false);
  const { embeddedCore } = useDesktopChrome();
  const canManage = useCanManageHost();
  const [idle, setIdle] = useState<string>("");
  const savedIdle = settings?.idleReleaseMinutes;
  useEffect(() => {
    if (savedIdle !== undefined) setIdle(String(savedIdle));
  }, [savedIdle]);
  return (
    <section>
      <SectionTitle title={t("settings.general")} />
      <Group>
        <Row label={t("settings.language")} labelId={languageLabelId}>
          <LanguageSelect value={language} labelledBy={languageLabelId} onChange={setLanguage} />
        </Row>
      </Group>
      {!canManage ? <p className="mt-4 mb-2 text-xs text-muted-foreground">{t("settings.hostOnly")}</p> : null}
      <Group className={canManage ? "mt-4" : undefined}>
        <Row label={t("settings.externalEditor")} hint={t("settings.externalEditorHint")}>
          <EditorSelect value={settings?.externalEditor ?? null} disabled={!settings} onChange={(externalEditor) => void update({ externalEditor })} />
        </Row>
        <Row label={t("settings.idleRelease")} hint={t("settings.idleReleaseHint")}>
          <Input
            type="number"
            min={0}
            disabled={!canManage || !settings}
            value={idle}
            aria-label={t("settings.idleRelease")}
            onChange={(event) => setIdle(event.target.value)}
            onBlur={() => {
              const minutes = Math.max(0, Math.round(Number(idle) || 0));
              if (settings && minutes !== settings.idleReleaseMinutes) void update({ idleReleaseMinutes: minutes });
              else if (settings) setIdle(String(settings.idleReleaseMinutes));
            }}
            className="w-20 text-right tabular-nums"
          />
        </Row>
      </Group>
      {embeddedCore && !remoteClient ? (
        <>
          <SubTitle>{t("settings.background")}</SubTitle>
          <Group>
            <LaunchAtLoginSetting />
            <CloseToTraySetting />
          </Group>
        </>
      ) : null}
    </section>
  );
}

function SubTitle({ children, first }: { children: ReactNode; first?: boolean }) {
  return <h3 className={cn("mb-2 ps-1 text-xs font-medium uppercase tracking-wider text-muted-foreground/85", !first && "mt-7")}>{children}</h3>;
}

function ThreadsSection() {
  const t = useT();
  const sidebarOrder = usePrefs((s) => s.sidebarOrder);
  const hideDisabled = usePrefs((s) => s.hideDisabledAgentHistory);
  const bypassMemoryScope = usePrefs((s) => s.bypassMemoryScope);
  return (
    <section>
      <SectionTitle title={t("settings.threads")} />
      <SubTitle first>{t("settings.sidebarHistory")}</SubTitle>
      <Group>
        <Row label={t("settings.sidebarOrder")}>
          <Segmented<SidebarOrder>
            value={sidebarOrder}
            onChange={setSidebarOrder}
            options={[
              { value: "projects", label: t("settings.sidebarOrder.projects") },
              { value: "quickChats", label: t("settings.sidebarOrder.quickChats") },
            ]}
          />
        </Row>
        <Row label={t("settings.activityWindow")} hint={t("settings.activityWindowHint")}>
          <ActivityWindow />
        </Row>
        <Row label={t("settings.hideDisabledHistory")} hint={t("settings.hideDisabledHistoryHint")}>
          <Switch checked={hideDisabled} aria-label={t("settings.hideDisabledHistory")} onCheckedChange={setHideDisabledAgentHistory} />
        </Row>
      </Group>
      <SubTitle>{t("settings.aiHelpers")}</SubTitle>
      <Group>
        <AutoTitleSetting />
        <CommitMessageAgentSetting />
      </Group>
      <SubTitle>{t("settings.permissions")}</SubTitle>
      <Group>
        <Row label={t("settings.bypassMemory")} hint={t("settings.bypassMemoryHint")}>
          <Segmented<BypassMemoryScope>
            value={bypassMemoryScope}
            onChange={setBypassMemoryScope}
            options={[
              { value: "project", label: t("settings.bypassMemory.project") },
              { value: "global", label: t("settings.bypassMemory.global") },
            ]}
          />
        </Row>
      </Group>
    </section>
  );
}

function FontFamilyRow({
  label,
  hint,
  value,
  requireMonospace,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  requireMonospace?: boolean;
  onChange: (next: string) => void;
}) {
  const t = useT();
  const labelId = useId();
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    setInvalid(false);
  }, [value]);

  return (
    <Row
      label={label}
      labelId={labelId}
      hint={invalid ? <span className="text-warning-foreground">{t(requireMonospace ? "settings.fontInvalidMono" : "settings.fontInvalid")}</span> : hint}
    >
      <FontPicker
        labelId={labelId}
        value={value}
        defaultLabel={t("settings.fontScale.default")}
        requireMonospace={requireMonospace}
        onChange={onChange}
        onInvalidChange={setInvalid}
      />
    </Row>
  );
}

function AppearanceSection() {
  const t = useT();
  const theme = usePrefs((s) => s.theme);
  const chatFontSize = usePrefs((s) => s.chatFontSize);
  const activeScale = fontScaleForSize(chatFontSize);
  const [sizeDraft, setSizeDraft] = useState<string | null>(null);
  const fontSans = usePrefs((s) => s.fontSans);
  const fontMono = usePrefs((s) => s.fontMono);
  const codeWrap = usePrefs((s) => s.codeWrap);
  const chatWidth = usePrefs((s) => s.chatWidth);
  const paperGrain = usePrefs((s) => s.paperGrain);
  const glassStrength = usePrefs((s) => s.glassStrength);

  const parseFontSizeDraft = (raw: string): number | null => {
    const ascii = raw
      .trim()
      .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/[，．,]/g, ".");
    if (!/^\d+(?:\.\d+)?$/.test(ascii)) return null;
    const parsed = Number(ascii);
    return Number.isFinite(parsed) ? parsed : null;
  };

  const commitFontSize = (raw: string) => {
    const parsed = parseFontSizeDraft(raw);
    if (parsed !== null) setChatFontSize(parsed);
    setSizeDraft(null);
  };

  return (
    <section>
      <SectionTitle title={t("settings.appearance")} />
      <Group>
        <Row label={t("settings.theme")}>
          <Segmented<ThemePref>
            value={theme}
            onChange={setTheme}
            options={[
              { value: "light", label: t("settings.themeLight"), icon: SunIcon },
              { value: "dark", label: t("settings.themeDark"), icon: MoonIcon },
              { value: "system", label: t("settings.themeSystem"), icon: MonitorIcon },
            ]}
          />
        </Row>
      </Group>
      <ThemeGallery />
      <SubTitle>{t("settings.surfaceStyle")}</SubTitle>
      <Group>
        <Row label={t("settings.glassStrength")} hint={t("settings.glassStrengthHint")}>
          <Segmented<GlassStrength>
            value={glassStrength}
            onChange={setGlassStrength}
            options={[
              { value: "clear", label: t("settings.glassStrength.clear") },
              { value: "balanced", label: t("settings.glassStrength.balanced") },
              { value: "solid", label: t("settings.glassStrength.solid") },
            ]}
          />
        </Row>
        <Row label={t("settings.paperGrain")} hint={t("settings.paperGrainHint")}>
          <Switch checked={paperGrain} aria-label={t("settings.paperGrain")} onCheckedChange={setPaperGrain} />
        </Row>
      </Group>
      <SubTitle>{t("settings.readingLayout")}</SubTitle>
      <Group>
        <Row label={t("settings.fontScale")}>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Segmented<FontScale>
              value={(activeScale ?? "") as FontScale}
              onChange={(scale) => {
                setSizeDraft(null);
                setFontScale(scale);
              }}
              options={[
                { value: "compact", label: t("settings.fontScale.compact") },
                { value: "default", label: t("settings.fontScale.default") },
                { value: "large", label: t("settings.fontScale.large") },
                { value: "xlarge", label: t("settings.fontScale.xlarge") },
              ]}
            />
            <div className="flex items-center gap-1.5">
              <Input
                type="text"
                inputMode="decimal"
                value={sizeDraft ?? String(chatFontSize)}
                aria-label={`${t("settings.fontScale")} (${MIN_CHAT_FONT_SIZE}–${MAX_CHAT_FONT_SIZE} px)`}
                onChange={(event) => setSizeDraft(event.currentTarget.value)}
                onBlur={(event) => commitFontSize(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.currentTarget.blur();
                  } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                    event.preventDefault();
                    const parsed = sizeDraft !== null ? parseFontSizeDraft(sizeDraft) : null;
                    const start = parsed ?? chatFontSize;
                    const delta = event.key === "ArrowUp" ? 0.5 : -0.5;
                    setSizeDraft(null);
                    setChatFontSize(start + delta);
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setSizeDraft(null);
                  }
                }}
                className="h-8 w-16 px-2 text-center text-xs tabular-nums"
              />
              <span className="text-xs text-muted-foreground">px</span>
            </div>
          </div>
        </Row>
        <Row label={t("settings.chatWidth")}>
          <Segmented<ChatWidth>
            value={chatWidth}
            onChange={setChatWidth}
            options={[
              { value: "standard", label: t("settings.chatWidth.standard") },
              { value: "wide", label: t("settings.chatWidth.wide") },
              { value: "full", label: t("settings.chatWidth.full") },
            ]}
          />
        </Row>
      </Group>
      <SubTitle>{t("settings.typographyCode")}</SubTitle>
      <Group>
        <FontFamilyRow
          label={t("settings.interfaceFont")}
          hint={t("settings.interfaceFontHint")}
          value={fontSans}
          onChange={setFontSans}
        />
        <FontFamilyRow
          label={t("settings.codeFont")}
          hint={t("settings.codeFontHint")}
          value={fontMono}
          requireMonospace
          onChange={setFontMono}
        />
        <Row label={t("settings.codeWrap")} hint={t("settings.codeWrapHint")}>
          <Switch checked={codeWrap} aria-label={t("settings.codeWrap")} onCheckedChange={setCodeWrap} />
        </Row>
        <div className="px-4 py-3.5">
          <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground/75">
            {t("settings.typographyPreview")}
          </div>
          <div className="chat-prose rounded-xl border border-foreground/[0.07] bg-background/45 px-3.5 py-2.5 dark:border-white/[0.08] dark:bg-black/20">
            <p className="m-0 leading-relaxed text-foreground">
              {t("settings.typographyPreviewBody")}{" "}
              <code className="rounded-md border border-primary/25 bg-primary/12 px-1.5 py-0.5 font-mono text-[0.82em] text-primary">
                lunee serve
              </code>
            </p>
            <div className="mt-1.5 font-mono text-xs text-muted-foreground">
              const theme = &quot;Still Glass&quot;; // 1234567890
            </div>
          </div>
        </div>
      </Group>
    </section>
  );
}

function KeyboardSection() {
  const t = useT();
  const sendKey = usePrefs((s) => s.sendKey);
  const changed = usePrefs((s) => Object.keys(s.keybindings).length > 0);
  const desktop = useDesktopChrome().chrome !== "web";
  const mod = isMac ? "⌘" : "Ctrl";
  const sendLabel = (key: SendKey) => t(`settings.sendKey.${key}`, { mod });
  return (
    <section>
      <SectionTitle
        title={t("settings.keyboard")}
        action={
          changed ? (
            <Button size="sm" variant="outline" onClick={resetKeybindings}>
              <RotateCcwIcon />
              {t("settings.shortcutsResetAll")}
            </Button>
          ) : undefined
        }
      />
      <Group>
        <Row label={t("settings.sendKey")} hint={t("settings.sendKeyHint")}>
          <Menu>
            <MenuTrigger render={<Button size="sm" variant="outline" className="max-w-64 min-w-40 justify-between" />}>
              <span className="truncate">{sendLabel(sendKey)}</span>
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
            </MenuTrigger>
            <MenuPopup align="end" className="w-72">
              <MenuRadioGroup value={sendKey} onValueChange={(next) => setSendKey(next as SendKey)}>
                {SEND_KEYS.map((key) => (
                  <MenuRadioItem key={key} value={key}>
                    {sendLabel(key)}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        </Row>
      </Group>
      <SubTitle>{t("settings.shortcuts")}</SubTitle>
      <p className="-mt-1 mb-2 text-xs text-muted-foreground">{t("settings.shortcutsHint")}</p>
      <Group>
        {COMMANDS.map((command) => (
          <ShortcutRow key={command.id} id={command.id} label={t(command.label)} />
        ))}
      </Group>
      <SubTitle>{t("settings.shortcutsFixed")}</SubTitle>
      <Group>
        <Row label={t("keys.answer")}>
          <Kbd>1–9</Kbd>
        </Row>
        <Row label={t("keys.jumpActive")}>
          <Kbd>{isMac ? "⌥1–9" : "Alt+1–9"}</Kbd>
        </Row>
        {desktop ? (
          <Row label={t("keys.zoom")}>
            <Kbd>{isMac ? "⌘=  ⌘−  ⌘0" : "Ctrl+=  Ctrl+−  Ctrl+0"}</Kbd>
          </Row>
        ) : null}
      </Group>
    </section>
  );
}

function ShortcutRow({ id, label }: { id: CommandId; label: string }) {
  const t = useT();
  const current = useBinding(id);
  const [recording, setRecording] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const apply = useCallback(
    (shortcut: string) => {
      const found = bindingProblem(id, shortcut);
      if (found) {
        setProblem(
          found.kind === "modifier"
            ? t("settings.shortcutNeedsModifier", { mod: isMac ? "⌘" : "Ctrl" })
            : t("settings.shortcutConflict", { command: t(found.by) }),
        );
        return false;
      }
      setKeybinding(id, shortcut === defaultBinding(id) ? null : shortcut);
      setProblem(null);
      return true;
    },
    [id, t],
  );
  useEffect(() => {
    if (!recording) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
      if (plain && event.key === "Escape" && id !== "stop") {
        setRecording(false);
        return;
      }
      if (plain && (event.key === "Backspace" || event.key === "Delete")) {
        setKeybinding(id, "");
        setRecording(false);
        setProblem(null);
        return;
      }
      const shortcut = shortcutFromEvent(event);
      if (!shortcut) return;
      if (apply(shortcut)) setRecording(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, id, apply]);
  const isDefault = current === defaultBinding(id);
  const hint = problem ?? (id === "stop" && isBareShortcut(current) ? t("keys.stopHint") : undefined);
  return (
    <Row label={label} hint={hint ? <span className={problem ? "text-destructive-foreground" : undefined}>{hint}</span> : undefined}>
      <div className="flex items-center gap-1">
        {!isDefault ? (
          <Tip label={t("settings.shortcutReset")}>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={t("settings.shortcutReset")}
              onClick={() => apply(defaultBinding(id))}
            >
              <RotateCcwIcon />
            </Button>
          </Tip>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          aria-pressed={recording}
          aria-label={`${label}: ${current ? formatShortcut(current) : t("settings.shortcutOff")}`}
          className={cn("min-w-28 justify-center tabular-nums", recording && "border-primary text-primary", !current && "text-muted-foreground")}
          onClick={() => {
            setProblem(null);
            setRecording((value) => !value);
          }}
          onBlur={() => setRecording(false)}
        >
          {recording ? t("settings.shortcutRecord") : current ? formatShortcut(current) : t("settings.shortcutOff")}
        </Button>
      </div>
    </Row>
  );
}

const PUSH_BLOCKER_HINTS = {
  "needs-https": "settings.pushNeedsHttps",
  "install-first": "settings.pushInstallFirst",
  unsupported: "settings.pushUnsupported",
  blocked: "settings.pushBlocked",
} as const;

/** The one notification choice a paired device makes for itself: push to this browser. */
function DevicePush() {
  const t = useT();
  const lang = useLang();
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    client()
      .request("push.status", {})
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);
  const blocker = pushBlocker(status);
  const subscribed = !!status?.subscribed;
  const toggle = async (on: boolean) => {
    if (!status) return;
    setBusy(true);
    try {
      setStatus(on ? await enablePush(status, lang) : await disablePush());
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Group>
      <Row label={t("settings.pushDevice")} hint={t(blocker && !subscribed ? PUSH_BLOCKER_HINTS[blocker] : "settings.pushHint")}>
        <Switch
          checked={subscribed}
          disabled={busy || !status || (!!blocker && !subscribed)}
          aria-label={t("settings.pushDevice")}
          onCheckedChange={(on) => void toggle(on)}
        />
      </Row>
    </Group>
  );
}

function NotificationsSection() {
  const t = useT();
  const { settings, update } = useSettings();
  const remoteClient = useStore((s) => s.app?.remoteClient ?? false);
  const notif = resolvedNotificationSettings(settings);
  const canManage = useCanManageHost();
  const disabled = !canManage || !settings;
  const alertsOff = notif.mode === "off";
  const modes: NotificationMode[] = ["off", "notifications", "sound", "notifications_and_sound"];
  const modeLabel = (mode: NotificationMode) => t(`settings.notificationsMode.${mode}`);
  const soundLabel = (sound: NotificationSound) => t(`settings.notificationsSound.${sound}`);
  const patchNotif = (patch: Partial<NotificationSettings>) => void update({ notifications: patch });
  const playSample = async (sound: NotificationSound) => {
    const result = await playNotificationChime("complete", sound);
    if (result === "failed") toast.error(t("settings.notificationsTestSoundFailed"));
    return result;
  };
  const testAlert = () => {
    if (alertsOff) {
      toast.info(t("settings.notificationsTestOff"));
      return;
    }
    if (hasSound(notif.mode)) {
      void playSample(notif.sound).then((result) => {
        if (result === "scheduled" && notif.mode === "sound") toast.success(t("settings.notificationsTestSound"));
      });
    }
    if (hasPopup(notif.mode)) {
      if (!remoteClient) {
        void client()
          .request("app.notify", {
            title: t("app.name"),
            body: t("settings.notificationsTestBody"),
          })
          .catch((error) => toast.error(errorMessage(error)));
      } else {
        toast.info(t("settings.notificationsTestHost"));
      }
    }
  };
  return (
    <section>
      <SectionTitle
        title={t("settings.notifications")}
        action={
          <Button size="sm" variant="outline" onClick={testAlert}>
            <BellIcon />
            {t("settings.notificationsTest")}
          </Button>
        }
      />
      {remoteClient ? (
        <>
          <DevicePush />
          {!canManage ? <p className="mt-4 mb-2 text-xs text-muted-foreground">{t("settings.hostOnly")}</p> : null}
        </>
      ) : null}
      <Group className={remoteClient && canManage ? "mt-4" : undefined}>
        <Row label={t("settings.notificationsMode")} hint={t("settings.notificationsHint")}>
          <Menu>
            <MenuTrigger disabled={disabled} render={<Button size="sm" variant="outline" className="min-w-40 justify-between" />}>
              <span className="truncate">{modeLabel(notif.mode)}</span>
              <ChevronDownIcon className="size-3.5 opacity-70" />
            </MenuTrigger>
            <MenuPopup align="end" className="w-48">
              <MenuRadioGroup
                value={notif.mode}
                onValueChange={(next) => {
                  const mode = next as NotificationMode;
                  if (hasSound(mode)) unlockNotificationAudio();
                  patchNotif({ mode });
                }}
              >
                {modes.map((mode) => (
                  <MenuRadioItem key={mode} value={mode}>
                    {modeLabel(mode)}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        </Row>
        {hasSound(notif.mode) ? (
          <Row label={t("settings.notificationsSound")}>
            <Menu>
              <MenuTrigger disabled={disabled} render={<Button size="sm" variant="outline" className="min-w-40 justify-between" />}>
                <span className="truncate">{soundLabel(notif.sound)}</span>
                <ChevronDownIcon className="size-3.5 opacity-70" />
              </MenuTrigger>
              <MenuPopup align="end" className="w-48">
                <MenuRadioGroup
                  value={notif.sound}
                  onValueChange={(next) => {
                    const sound = next as NotificationSound;
                    void playSample(sound);
                    patchNotif({ sound });
                  }}
                >
                  {NOTIFICATION_SOUNDS.map((sound) => (
                    <MenuRadioItem key={sound} value={sound} closeOnClick={false}>
                      {soundLabel(sound)}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
          </Row>
        ) : null}
        {!alertsOff ? (
          <Row label={t("settings.notificationsBackgroundOnly")} hint={t("settings.notificationsBackgroundOnlyHint")}>
            <Switch
              checked={notif.backgroundOnly}
              disabled={disabled}
              aria-label={t("settings.notificationsBackgroundOnly")}
              onCheckedChange={(backgroundOnly) => patchNotif({ backgroundOnly })}
            />
          </Row>
        ) : null}
      </Group>
      {!alertsOff ? (
        <>
          <SubTitle>{t("settings.notificationsEvents")}</SubTitle>
          <Group>
            <Row label={t("settings.notificationsOnComplete")}>
              <Switch
                checked={notif.onComplete}
                disabled={disabled}
                aria-label={t("settings.notificationsOnComplete")}
                onCheckedChange={(onComplete) => patchNotif({ onComplete })}
              />
            </Row>
            <Row label={t("settings.notificationsOnInput")}>
              <Switch
                checked={notif.onInput}
                disabled={disabled}
                aria-label={t("settings.notificationsOnInput")}
                onCheckedChange={(onInput) => patchNotif({ onInput })}
              />
            </Row>
            <Row label={t("settings.notificationsOnError")}>
              <Switch
                checked={notif.onError}
                disabled={disabled}
                aria-label={t("settings.notificationsOnError")}
                onCheckedChange={(onError) => patchNotif({ onError })}
              />
            </Row>
            <Row label={t("settings.notificationsHidePreview")} hint={t("settings.notificationsHidePreviewHint")}>
              <Switch
                checked={notif.hidePreview}
                disabled={disabled}
                aria-label={t("settings.notificationsHidePreview")}
                onCheckedChange={(hidePreview) => patchNotif({ hidePreview })}
              />
            </Row>
          </Group>
        </>
      ) : null}
      <SubTitle>{t("settings.notificationsBadgeGroup")}</SubTitle>
      <Group>
        <Row label={t("settings.notificationsBadge")} hint={t("settings.notificationsBadgeHint")}>
          <Switch
            checked={notif.badgeEnabled}
            disabled={disabled}
            aria-label={t("settings.notificationsBadge")}
            onCheckedChange={(badgeEnabled) => patchNotif({ badgeEnabled })}
          />
        </Row>
        {notif.badgeEnabled ? (
          <>
            <Row label={t("settings.notificationsBadgeScope")}>
              <Segmented<BadgeScope>
                value={notif.badgeScope}
                disabled={disabled}
                onChange={(badgeScope) => patchNotif({ badgeScope })}
                options={[
                  { value: "attention", label: t("settings.notificationsBadgeScope.attention") },
                  { value: "needs_input", label: t("settings.notificationsBadgeScope.needs_input") },
                ]}
              />
            </Row>
            <Row label={t("settings.notificationsBadgeClear")}>
              <Segmented<BadgeClearMode>
                value={notif.badgeClear}
                disabled={disabled}
                onChange={(badgeClear) => patchNotif({ badgeClear })}
                options={[
                  { value: "on_thread_open", label: t("settings.notificationsBadgeClear.on_thread_open") },
                  { value: "on_window_focus", label: t("settings.notificationsBadgeClear.on_window_focus") },
                ]}
              />
            </Row>
          </>
        ) : null}
      </Group>
    </section>
  );
}

function UsageSection() {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const connection = useStore((s) => s.connection);
  const showLimits = usePrefs((s) => s.composerShowLimits);
  const usageDisplay = usePrefs((s) => s.usageDisplay);
  const showContext = usePrefs((s) => s.composerShowContext);
  const now = useNow(30_000);
  const [stats, setStats] = useState<UsageStatsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshingQuotas, setRefreshingQuotas] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (connection !== "open") {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    client()
      .request("usage.stats", {})
      .then((result) => {
        if (!alive) return;
        setStats(result);
        setError(null);
      })
      .catch((failure) => {
        if (alive) setError(errorMessage(failure));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [connection]);

  const handleRefreshQuotas = () => {
    if (refreshingQuotas) return;
    setRefreshingQuotas(true);
    void actions
      .refreshAgents()
      .catch((failure) => toast.error(errorMessage(failure)))
      .finally(() => setRefreshingQuotas(false));
  };

  const quotaEntries = agents.filter((agent) => agent.installed && agent.rateLimits && agent.rateLimits.length > 0);
  const limitsMode: "off" | UsageDisplay = showLimits ? usageDisplay : "off";
  const primaryKey = usageDisplay === "used" ? "usage.used" : "usage.remaining";
  const number = (value: number | null | undefined) => (value == null ? "—" : value.toLocaleString());
  const money = (value: number | null | undefined) => (value == null ? "—" : `$${value.toFixed(2)}`);
  const credits = (value: number | null | undefined) => (value != null && value > 0 ? formatCredits(value) : "—");
  const threadTotal = stats?.agents.reduce((sum, agent) => sum + agent.threads, 0) ?? 0;

  return (
    <section>
      <SectionTitle
        title={t("settings.usage")}
        action={
          <Button size="sm" variant="outline" disabled={refreshingQuotas} onClick={handleRefreshQuotas}>
            <RefreshCwIcon className={cn("size-3.5", refreshingQuotas && "animate-spin")} />
            {t("changes.refresh")}
          </Button>
        }
      />
      <SubTitle first>{t("usage.liveQuotas")}</SubTitle>
      {quotaEntries.length === 0 ? (
        <Group>
          <div className="px-4 py-3 text-xs text-muted-foreground">{t("usage.hint")}</div>
        </Group>
      ) : (
        <Group>
          {quotaEntries.map((agent) => {
            const { limits, updatedAt, provider, source } = rateLimitSource(null, agent);
            const age = snapshotAge(updatedAt, now, t);
            const meta = [source ?? (provider ? t("usage.viaLocal", { provider }) : null), age].filter(Boolean).join(" · ");
            return (
              <div key={agent.id} className="flex flex-col gap-2 px-4 py-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
                    <AgentIcon agentId={agent.id} className="size-4 shrink-0" />
                    <span className="truncate">{agent.name}</span>
                  </span>
                  {meta ? <span className="min-w-0 truncate text-[11px] text-muted-foreground">{meta}</span> : null}
                </div>
                <div className="flex flex-col gap-1.5">
                  {limits.map((limit) => {
                    const percent = shownPercent(limit, usageDisplay);
                    const reset = resetLabel(limit, now, t);
                    const tone = limitTone(limit);
                    return (
                      <div key={limit.label} className="flex items-center gap-2.5 text-xs tabular-nums">
                        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={limit.label}>
                          {shortLimitLabel(limit.label, limits.map((entry) => entry.label))}
                        </span>
                        <div className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-foreground/[0.08] dark:bg-white/[0.1]">
                          <div
                            className={cn("h-full rounded-full transition-[width]", limitBarTone(limit))}
                            style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}
                          />
                        </div>
                        <span className={cn("w-16 shrink-0 text-right font-medium", tone)}>
                          {t(primaryKey, { n: percent })}
                        </span>
                        <span className="hidden w-20 shrink-0 truncate text-right text-[11px] text-muted-foreground sm:inline">
                          {reset ?? ""}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </Group>
      )}
      <SubTitle>{t("settings.usageLimits")}</SubTitle>
      <Group>
        <Row label={t("settings.composerShowLimits")} hint={t("settings.composerShowLimitsHint")}>
          <Segmented<"off" | UsageDisplay>
            label={t("settings.composerShowLimits")}
            value={limitsMode}
            onChange={(value) => {
              setComposerShowLimits(value !== "off");
              if (value !== "off") setUsageDisplay(value);
            }}
            options={[
              { value: "off", label: t("settings.usageDisplay.off") },
              { value: "remaining", label: t("settings.usageDisplay.remaining") },
              { value: "used", label: t("settings.usageDisplay.used") },
            ]}
          />
        </Row>
        <Row label={t("settings.composerShowContext")}>
          <Switch checked={showContext} aria-label={t("settings.composerShowContext")} onCheckedChange={setComposerShowContext} />
        </Row>
      </Group>
      <SubTitle>{t("usage.historyStats")}</SubTitle>
      {connection !== "open" ? (
        <Group>
          <p className="px-4 py-3 text-xs text-muted-foreground">{t(connection === "closed" ? "conn.lost" : "conn.connecting")}</p>
        </Group>
      ) : loading ? (
        <div className="flex justify-center py-8"><Spinner className="size-4 text-muted-foreground" /></div>
      ) : error ? (
        <Group>
          <p className="px-4 py-3 text-xs text-destructive-foreground">{error}</p>
        </Group>
      ) : !stats || threadTotal === 0 ? (
        <Group>
          <p className="px-4 py-3 text-sm text-muted-foreground">{t("usage.empty")}</p>
        </Group>
      ) : (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
            {[
              { label: t("item.input"), value: number(stats.usage.input) },
              { label: t("item.output"), value: number(stats.usage.output) },
              { label: t("usage.cost"), value: money(stats.usage.costUsd) },
              { label: t("usage.credits"), value: credits(stats.usage.credits) },
              { label: t("usage.threads"), value: threadTotal.toLocaleString() },
            ].map((tile) => (
              <div
                key={tile.label}
                className="rounded-2xl border border-white/60 bg-popover/78 p-3 shadow-[inset_0_1px_0_rgb(255_255_255/70%),0_4px_14px_-8px_rgb(22_30_58/12%)] backdrop-blur-md dark:border-white/[0.1] dark:bg-card/72 dark:shadow-[inset_0_1px_0_rgb(255_255_255/8%),0_6px_18px_-10px_rgb(0_0_0/50%)]"
              >
                <div className="text-[11px] text-muted-foreground">{tile.label}</div>
                <div className="mt-1 truncate font-mono text-sm font-medium tabular-nums text-foreground">{tile.value}</div>
              </div>
            ))}
          </div>
          <div>
            <div className="mb-1.5 ps-1 text-xs font-medium text-muted-foreground">{t("usage.byAgent")}</div>
            <Group>
              {stats.agents.map((row) => {
                const agent = agents.find((entry) => entry.id === row.agentId);
                return (
                  <div key={row.agentId} className="flex items-center gap-2.5 px-4 py-2.5 text-xs">
                    <AgentIcon agentId={row.agentId} className="size-4.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">{agent?.name ?? row.agentId}</span>
                    <span className="shrink-0 text-muted-foreground tabular-nums">{row.threads}</span>
                    <span className="shrink-0 font-mono tabular-nums text-foreground/85">{number((row.usage.input ?? 0) + (row.usage.output ?? 0))}</span>
                    {row.usage.credits != null && row.usage.credits > 0 ? (
                      <span className="w-16 shrink-0 text-right font-mono tabular-nums text-info-foreground">{formatCredits(row.usage.credits)}</span>
                    ) : (
                      <span className="w-16 shrink-0 text-right font-mono tabular-nums text-muted-foreground">{money(row.usage.costUsd)}</span>
                    )}
                  </div>
                );
              })}
            </Group>
          </div>
          <div>
            <div className="mb-1.5 ps-1 text-xs font-medium text-muted-foreground">{t("usage.recent")}</div>
            <Group>
              {stats.threads.map((row) => (
                <button
                  key={row.threadId}
                  type="button"
                  onClick={() => actions.navigate({ view: "thread", threadId: row.threadId })}
                  className="flex w-full cursor-pointer items-center gap-2.5 px-4 py-2.5 text-left text-xs transition-colors hover:bg-accent/55 dark:hover:bg-white/[0.04]"
                >
                  <span className="min-w-0 flex-1 truncate text-foreground">{row.title || row.threadId}</span>
                  <span className="hidden shrink-0 text-muted-foreground sm:inline">{row.agentId}</span>
                  <span className="w-20 shrink-0 text-right font-mono tabular-nums text-muted-foreground">
                    {number(row.usage.input)}{" / "}{number(row.usage.output)}
                  </span>
                  {row.usage.credits != null && row.usage.credits > 0 ? (
                    <span className="w-16 shrink-0 text-right font-mono tabular-nums text-info-foreground">{formatCredits(row.usage.credits)}</span>
                  ) : (
                    <span className="w-16 shrink-0 text-right font-mono tabular-nums text-muted-foreground">{money(row.usage.costUsd)}</span>
                  )}
                </button>
              ))}
            </Group>
          </div>
        </div>
      )}
    </section>
  );
}

function StorageSection() {

  const t = useT();
  const local = useIsLocalDesktop();
  const progress = useStore((s) => s.voiceProgress);
  const status = useStore((s) => s.storage);
  const [error, setError] = useState<string | null>(null);
  const [changing, setChanging] = useState<StorageKind | null>(null);
  const [browsing, setBrowsing] = useState<StorageKind | null>(null);
  const [clearing, setClearing] = useState(false);
  const indexError = useStore((s) => s.app?.indexError);

  const refresh = () => {
    setError(null);
    actions.refreshStorage().catch((failure) => setError(errorMessage(failure)));
  };

  const clearDiagnostics = async () => {
    setClearing(true);
    try {
      actions.setStorage(await client().request("storage.clearDiagnostics", {}));
    } catch (failure) {
      toast.error(errorMessage(failure));
    } finally {
      setClearing(false);
    }
  };
  const connection = useStore((s) => s.connection);
  useEffect(() => {
    if (connection === "open") refresh();
  }, [connection]);

  const apply = async (kind: StorageKind, path: string | null) => {
    setChanging(kind);
    try {
      actions.setStorage(await client().request("storage.set", path ? { kind, path } : { kind }));
      if (kind === "voice") void actions.refreshVoice();
    } catch (failure) {
      toast.error(failure instanceof RpcFailure && failure.code === "bad_request" ? t("storage.unusable") : errorMessage(failure));
    } finally {
      setChanging(null);
    }
  };

  const change = async (kind: StorageKind, current: string) => {
    if (!canPickSystemFolder()) {
      setBrowsing(kind);
      return;
    }
    const path = await pickSystemFolder(current);
    if (path) await apply(kind, path);
  };

  if (!status) return error ? (
    <div className="flex items-center justify-between gap-3">
      <p role="alert" className="text-sm text-destructive-foreground">{error}</p>
      <Button size="sm" variant="outline" onClick={refresh}>{t("common.retry")}</Button>
    </div>
  ) : <Spinner className="mx-auto my-10 block text-muted-foreground" />;

  const moving = progress?.stage === "moving" && !progress.done;
  const movedPercent = moving && progress.totalBytes > 0 ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100)) : 0;
  const locked = changing !== null || moving;
  const chosen = (kind: StorageKind, folder: StorageStatus["voice"]) => ({
    busy: changing === kind || (kind === "voice" && moving),
    disabled: locked,
    onChange: () => void change(kind, folder.path),
    onReset: folder.custom ? () => void apply(kind, null) : undefined,
  });
  return (
    <section>
      <SectionTitle title={t("settings.storage")} />
      <Group>
        <StorageRow label={t("storage.quickChats")} note={t("storage.quickChatsHint")} folder={status.quickChats} open={local} {...chosen("quick_chats", status.quickChats)} />
        {status.earlierQuickChats
          .filter((folder) => folder.bytes > 0)
          .map((folder) => (
            <StorageRow key={folder.path} label={t("storage.earlierQuickChats")} folder={folder} open={local} />
          ))}
        <StorageRow label={t("storage.voice")} note={t("storage.voiceHint")} folder={status.voice} open={local} {...chosen("voice", status.voice)} />
        {moving ? (
          <div className="flex flex-col gap-1.5 px-4 py-3">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-primary transition-[width]" style={{ width: `${movedPercent}%` }} />
            </div>
            <div className="flex items-center justify-between text-xs tabular-nums text-muted-foreground">
              <span>{t("voice.moving")}</span>
              <span>{`${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}`}</span>
            </div>
          </div>
        ) : null}
        <StorageRow
          label={t("storage.data")}
          note={
            <span className="mt-1 flex flex-col gap-0.5">
              {status.dataParts.map((part) => (
                <span key={part.kind} className="flex flex-wrap items-baseline gap-x-1.5">
                  <span>
                    {t(STORAGE_PARTS[part.kind])}
                    <span className="tabular-nums"> · {formatBytes(part.bytes)}</span>
                  </span>
                  {part.kind === "diagnostics" ? (
                    <>
                      <span>{t("storage.diagnosticsHint")}</span>
                      <button
                        type="button"
                        className="text-foreground underline-offset-2 hover:underline disabled:opacity-50"
                        disabled={clearing}
                        onClick={() => void clearDiagnostics()}
                      >
                        {t("storage.clear")}
                      </button>
                    </>
                  ) : part.kind === "index" ? (
                    <span>{t("storage.indexHint")}</span>
                  ) : part.kind === "attachments" ? (
                    <span>{t("storage.attachmentsHint")}</span>
                  ) : null}
                </span>
              ))}
            </span>
          }
          folder={status.data}
          open={local}
        />
      </Group>
      {indexError ? (
        <p role="alert" className="mt-3 text-xs text-destructive-foreground [overflow-wrap:anywhere]">
          {t("storage.indexUnavailable")} {indexError}
        </p>
      ) : null}
      <FolderBrowser
        open={browsing !== null}
        onOpenChange={(open) => !open && setBrowsing(null)}
        onChoose={(path) => {
          if (browsing) void apply(browsing, path);
          setBrowsing(null);
        }}
      />
    </section>
  );
}

const STORAGE_PARTS = {
  index: "storage.index",
  diagnostics: "storage.diagnostics",
  attachments: "storage.attachments",
  browser: "storage.browser",
  other: "storage.other",
} as const satisfies Record<StoragePartKind, string>;

function StorageRow({
  label,
  note,
  folder,
  open,
  busy,
  disabled,
  onChange,
  onReset,
}: {
  label: string;
  note?: ReactNode;
  folder: StorageStatus["data"];
  open: boolean;
  busy?: boolean;
  disabled?: boolean;
  onChange?: () => void;
  onReset?: () => void;
}) {
  const t = useT();
  const path = displayPath(folder.path);
  return (
    <Row
      label={label}
      hint={
        <>
          <span className="block [overflow-wrap:anywhere]">
            <span className="font-mono">{path}</span>
            <span className="tabular-nums"> · {formatBytes(folder.bytes)}</span>
          </span>
          {note ? <span className="mt-0.5 block">{note}</span> : null}
        </>
      }
    >
      {open && folder.bytes > 0 ? (
        <Tip label={t("open.folder")}>
          <Button size="icon-sm" variant="ghost-muted" aria-label={t("open.folder")} onClick={() => void actions.openExternal(folder.path, "folder")}>
            <FolderOpenIcon />
          </Button>
        </Tip>
      ) : null}
      {onReset ? (
        <Tip label={t("storage.useDefault")}>
          <Button size="icon-sm" variant="ghost-muted" aria-label={t("storage.useDefault")} disabled={disabled} onClick={onReset}>
            <RotateCcwIcon />
          </Button>
        </Tip>
      ) : null}
      {onChange ? (
        <Button size="sm" variant="outline" disabled={disabled} onClick={onChange}>
          {busy ? <Spinner className="size-3.5" /> : null}
          {t("storage.change")}
        </Button>
      ) : null}
    </Row>
  );
}

function AboutSection() {
  const t = useT();
  const app = useStore((s) => s.app);
  const updateCheck = useStore((s) => s.updateCheck);
  const updateChecking = useStore((s) => s.updateChecking);
  const updateInstalling = useStore((s) => s.updateInstalling);
  const updateConfirm = useStore((s) => s.updateConfirm);
  const updateProgress = useStore((s) => s.updateProgress);
  const remoteClient = app?.remoteClient ?? false;

  const progressPercent =
    updateProgress?.totalBytes && updateProgress.totalBytes > 0
      ? Math.min(100, Math.round((updateProgress.downloadedBytes / updateProgress.totalBytes) * 100))
      : 0;

  const statusText = updateProgress?.error
    ? updateProgress.error
    : updateInstalling || (updateProgress && !updateProgress.done)
      ? updateProgress?.stage === "installing"
        ? t("update.installing")
        : t("update.downloading", { percent: progressPercent })
      : updateProgress?.stage === "restarting"
        ? t("update.restarting")
        : updateCheck?.available && updateCheck.latestVersion
          ? t("update.available", { version: updateCheck.latestVersion })
          : updateCheck
            ? t("update.upToDate")
            : t("update.notChecked");

  return (
    <section>
      <SectionTitle title={t("settings.about")} />
      <div className="mb-5 flex flex-col items-center rounded-2xl border border-white/60 bg-popover/78 px-6 py-7 text-center shadow-[inset_0_1px_0_rgb(255_255_255/70%),0_8px_24px_-10px_rgb(22_30_58/14%)] backdrop-blur-md dark:border-white/[0.1] dark:bg-card/72 dark:shadow-[inset_0_1px_0_rgb(255_255_255/8%),0_10px_28px_-12px_rgb(0_0_0/56%)]">
        <div className="mb-3 flex size-14 items-center justify-center rounded-2xl bg-primary/14 text-primary shadow-[inset_0_1px_0_rgb(255_255_255/30%)] ring-1 ring-primary/20">
          <LuneeMark className="size-8" />
        </div>
        <h3 className="text-lg font-semibold tracking-tight text-foreground">{t("app.name")}</h3>
        <div className="mt-1 flex items-center gap-2">
          <Badge variant="outline" className="font-mono text-xs tabular-nums">
            v{app?.version}
          </Badge>
          {updateCheck?.available ? (
            <Badge variant="info">{t("update.available", { version: updateCheck.latestVersion ?? "" })}</Badge>
          ) : null}
        </div>
        <p className="mt-2 max-w-sm text-xs text-muted-foreground">{statusText}</p>
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          <Button
            size="sm"
            variant="outline"
            className="rounded-full px-4"
            disabled={updateChecking || updateInstalling}
            onClick={() => void actions.checkUpdate(false)}
          >
            {updateChecking ? <Spinner className="size-3.5" /> : <RefreshCwIcon className="size-3.5" />}
            {updateChecking ? t("update.checking") : t("update.check")}
          </Button>
          {updateCheck?.available && !remoteClient ? (
            <Button
              size="sm"
              className="rounded-full px-4"
              disabled={updateInstalling}
              onClick={() => void actions.installUpdate()}
            >
              {updateInstalling ? <Spinner className="size-3.5" /> : <DownloadIcon className="size-3.5" />}
              {updateCheck.canAutoInstall ? t("update.installRestart") : t("update.downloadPage")}
            </Button>
          ) : null}
        </div>
        {updateProgress && !updateProgress.done && updateProgress.stage === "downloading" ? (
          <div className="mt-4 h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-foreground/[0.08] dark:bg-white/[0.1]">
            <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${progressPercent}%` }} />
          </div>
        ) : null}
      </div>
      {updateCheck?.available && (updateCheck.notes || updateCheck.releaseUrl) ? (
        <Group className="mb-5">
          <div className="px-4 py-3">
            <div className="flex items-baseline justify-between gap-3">
              <div className="text-sm font-medium text-foreground">
                {t("update.whatsNew", { version: `v${updateCheck.latestVersion ?? ""}` })}
              </div>
              {updateCheck.releaseUrl ? (
                <a
                  href={updateCheck.releaseUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex shrink-0 items-center gap-1 text-xs text-info-foreground underline-offset-2 hover:underline"
                >
                  {t("update.viewRelease")}
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </a>
              ) : null}
            </div>
            {updateCheck.notes ? (
              <div className="mt-2 max-h-72 overflow-y-auto pe-1">
                <Markdown text={updateCheck.notes} fileRefs={false} className="text-sm leading-relaxed text-foreground/90" />
              </div>
            ) : null}
          </div>
        </Group>
      ) : null}
      <SubTitle first>{t("settings.systemInfo")}</SubTitle>
      <Group>
        <Row label={t("settings.host")}>
          <span className="font-mono text-xs text-muted-foreground">
            {app?.hostname} · {app?.platform}
          </span>
        </Row>
        <Row label={t("settings.protocol")}>
          <span className="font-mono text-xs text-muted-foreground">v{app?.protocolVersion}</span>
        </Row>
      </Group>
      {updateConfirm ? (
        <Dialog open onOpenChange={(open) => !open && actions.dismissUpdateConfirm()}>
          <DialogPopup className="max-w-md">
            <div className="flex flex-col gap-4 p-5">
              <div className="flex flex-col gap-1.5 pe-8">
                <DialogTitle>{t("update.activeWorkTitle")}</DialogTitle>
                <DialogDescription>{t("update.activeWorkBody")}</DialogDescription>
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => actions.dismissUpdateConfirm()}>
                  {t("common.cancel")}
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    actions.dismissUpdateConfirm();
                    void actions.installUpdate(true);
                  }}
                >
                  {t("update.activeWorkConfirm")}
                </Button>
              </div>
            </div>
          </DialogPopup>
        </Dialog>
      ) : null}
    </section>
  );
}
