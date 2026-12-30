import {
  BellIcon,
  BotIcon,
  ChartColumnIcon,
  GlobeIcon,
  HardDriveIcon,
  InfoIcon,
  KeyboardIcon,
  MessageSquareIcon,
  MicIcon,
  PaletteIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { type SettingsSection, actions, useStore } from "~/state/store";
import { MobileSidebarButton } from "../Shell";
import { useHeaderChromeClass, useWindowDragProps } from "../WindowChrome";
import { Button } from "../ui/button";
import { Tip } from "../ui/overlay";
import { Input } from "../ui/primitives";
import { AboutSection } from "./AboutSection";
import { AgentsSection } from "./AgentsSection";
import { AppearanceSection } from "./AppearanceSection";
import { GeneralSection } from "./GeneralSection";
import { KeyboardSection } from "./KeyboardSection";
import { NotificationsSection } from "./NotificationsSection";
import { RemoteSection } from "./RemoteSection";
import { StorageSection } from "./StorageSection";
import { ThreadsSection } from "./ThreadsSection";
import { UsageSection } from "./UsageSection";
import { VoiceSection } from "./VoiceSection";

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
