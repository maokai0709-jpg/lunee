import {
  ChevronsUpDownIcon,
  GlobeIcon,
  LaptopIcon,
  MonitorIcon,
  PlusIcon,
  ServerIcon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { client } from "~/api/client";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogPopup,
  DialogTitle,
  Popover,
  PopoverPopup,
  PopoverTrigger,
} from "~/components/ui/overlay";
import { Input } from "~/components/ui/primitives";
import { useT } from "~/i18n";
import {
  isLocalDesktopShell,
  switchToLocalHost,
  switchToRemoteHost,
  syncDesktopHosts,
  useDesktopHosts,
} from "~/lib/desktopChrome";
import { cn } from "~/lib/utils";
import { addRecentHost, removeRecentHost, usePrefs } from "~/state/prefs";
import { actions, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";

function formatLatency(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1) return `${Math.max(1, Math.round(ms * 1000))}µs`;
  if (ms < 100) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function hostDisplayName(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

function parseHttpsOrigin(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.href !== `${url.origin}/`) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function HostSwitcher() {
  const t = useT();
  const hostsInfo = useDesktopHosts();
  const isLocal = isLocalDesktopShell();
  const connection = useStore((s) => s.connection);
  const app = useStore((s) => s.app);
  const recentHosts = usePrefs((s) => s.recentHosts);
  const [open, setOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);

  useEffect(() => {
    const onOpenAdd = () => {
      setOpen(false);
      setAddOpen(true);
    };
    window.addEventListener("lunee:open-add-host", onOpenAdd);
    return () => window.removeEventListener("lunee:open-add-host", onOpenAdd);
  }, []);

  useEffect(() => {
    if (!isLocal) return;
    void syncDesktopHosts(recentHosts);
  }, [isLocal, recentHosts]);

  useEffect(() => {
    if (!open || connection !== "open") return;
    let alive = true;
    const start = performance.now();
    client()
      .request("system.metrics", {})
      .then(() => {
        if (alive) setLatencyMs(performance.now() - start);
      })
      .catch(() => {
        if (alive) setLatencyMs(null);
      });
    return () => {
      alive = false;
    };
  }, [open, connection]);

  const remoteHosts = useMemo(() => {
    const merged = isLocal ? [...recentHosts, ...(hostsInfo?.hosts ?? [])] : (hostsInfo?.hosts ?? []);
    return [...new Set(merged)].filter((origin) => origin !== hostsInfo?.localOrigin);
  }, [isLocal, recentHosts, hostsInfo?.hosts, hostsInfo?.localOrigin]);

  if (!hostsInfo) return null;

  const activeOrigin = location.origin;
  const activeIsLocal = isLocal || activeOrigin === hostsInfo.localOrigin;
  const localLabel = activeIsLocal && app?.hostname ? app.hostname : hostsInfo.localName;
  const activeLabel = activeIsLocal ? localLabel : hostDisplayName(activeOrigin);
  const activeSubtitle = activeIsLocal ? t("host.local") : t("host.remote");
  const latencyText = connection === "open" ? formatLatency(latencyMs) : null;

  const handleSelectLocal = () => {
    setOpen(false);
    if (activeIsLocal) return;
    switchToLocalHost(false);
  };

  const handleSelectRemote = async (origin: string) => {
    setOpen(false);
    if (!activeIsLocal && origin === activeOrigin) return;
    try {
      if (isLocal) {
        addRecentHost(origin);
        await syncDesktopHosts([origin, ...remoteHosts.filter((item) => item !== origin)]);
      }
      await switchToRemoteHost(origin);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const handleOpenAdd = () => {
    setOpen(false);
    if (isLocal) {
      setAddOpen(true);
    } else {
      switchToLocalHost(true);
    }
  };

  const handleAddSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const origin = parseHttpsOrigin(draft);
    if (!origin) {
      toast.error(t("settings.hostInvalid"));
      return;
    }
    setBusy(true);
    try {
      addRecentHost(origin);
      await syncDesktopHosts([origin, ...remoteHosts.filter((item) => item !== origin)]);
      setAddOpen(false);
      setDraft("");
      await switchToRemoteHost(origin);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveHost = (event: React.MouseEvent, origin: string) => {
    event.stopPropagation();
    removeRecentHost(origin);
    void syncDesktopHosts(remoteHosts.filter((item) => item !== origin));
  };

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          type="button"
          aria-label={t("host.switch")}
          className="group flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-(--control-radius) px-2 text-start text-sm text-sidebar-foreground transition-colors hover:bg-sidebar-row-hover data-[popup-open]:bg-sidebar-row-active"
        >
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              connection === "open" ? "bg-emerald-600 dark:bg-emerald-500" : "bg-muted-foreground/45",
            )}
          />
          <span className="min-w-0 flex-1 truncate font-medium">{activeLabel}</span>
          <span className="shrink-0 text-xs text-sidebar-muted-foreground">{activeSubtitle}</span>
          <ChevronsUpDownIcon className="size-3.5 shrink-0 text-sidebar-muted-foreground/80" />
        </PopoverTrigger>
        <PopoverPopup
          side="bottom"
          align="start"
          sideOffset={6}
          className="w-[17rem] overflow-hidden rounded-2xl p-0"
        >
          <div className="flex flex-col gap-0.5 p-1.5">
            <button
              type="button"
              onClick={handleSelectLocal}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-start transition-colors",
                activeIsLocal ? "bg-sidebar-row-active/80" : "hover:bg-sidebar-row-hover",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  activeIsLocal && connection === "open"
                    ? "bg-emerald-600 dark:bg-emerald-500"
                    : "bg-muted-foreground/35",
                )}
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                  <LaptopIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{localLabel}</span>
                </span>
                <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                  <MonitorIcon className="size-3 shrink-0" />
                  <span className="truncate">{t("host.local")}</span>
                </span>
              </span>
              {activeIsLocal && latencyText ? (
                <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{latencyText}</span>
              ) : null}
            </button>

            {remoteHosts.map((origin) => {
              const active = !activeIsLocal && activeOrigin === origin;
              const name = hostDisplayName(origin);
              return (
                <div
                  key={origin}
                  role="button"
                  tabIndex={0}
                  onClick={() => void handleSelectRemote(origin)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      void handleSelectRemote(origin);
                    }
                  }}
                  className={cn(
                    "group/host flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-start transition-colors",
                    active ? "bg-sidebar-row-active/80" : "hover:bg-sidebar-row-hover",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      active && connection === "open"
                        ? "bg-emerald-600 dark:bg-emerald-500"
                        : "bg-muted-foreground/35",
                    )}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                      <ServerIcon className="size-3.5 shrink-0 text-rose-700/80 dark:text-rose-400" />
                      <span className="truncate">{name}</span>
                    </span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                      <GlobeIcon className="size-3 shrink-0" />
                      <span className="truncate font-mono">{origin}</span>
                    </span>
                  </span>
                  {active && latencyText ? (
                    <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{latencyText}</span>
                  ) : isLocal ? (
                    <button
                      type="button"
                      aria-label={t("host.remove")}
                      onClick={(event) => handleRemoveHost(event, origin)}
                      className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-background/80 hover:text-foreground group-hover/host:opacity-100 focus-visible:opacity-100"
                    >
                      <XIcon className="size-3.5" />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between border-t border-border/60 px-1.5 py-1.5">
            <button
              type="button"
              onClick={handleOpenAdd}
              className="flex flex-1 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-sidebar-row-hover"
            >
              <PlusIcon className="size-4 text-muted-foreground" />
              <span>{t("host.add")}</span>
            </button>
            <button
              type="button"
              aria-label={t("host.manage")}
              onClick={() => {
                setOpen(false);
                actions.navigate({ view: "settings", section: "remote" });
              }}
              className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-foreground"
            >
              <SettingsIcon className="size-4" />
            </button>
          </div>
        </PopoverPopup>
      </Popover>

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogPopup className="max-w-md p-5">
          <DialogTitle>{t("host.addTitle")}</DialogTitle>
          <DialogDescription className="mt-1">{t("settings.hostHint")}</DialogDescription>
          <form className="mt-4 grid gap-3" onSubmit={(event) => void handleAddSubmit(event)}>
            <Input
              autoFocus
              aria-label={t("settings.remoteProxyUrl")}
              type="url"
              autoCapitalize="none"
              spellCheck={false}
              disabled={busy}
              placeholder="https://100.82.76.3:47601"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <div className="flex items-center justify-end gap-2">
              <DialogClose render={<Button type="button" variant="ghost" size="sm" />}>
                {t("common.cancel")}
              </DialogClose>
              <Button type="submit" size="sm" disabled={!draft.trim() || busy}>
                {t("settings.connectHost")}
              </Button>
            </div>
          </form>
        </DialogPopup>
      </Dialog>
    </>
  );
}
