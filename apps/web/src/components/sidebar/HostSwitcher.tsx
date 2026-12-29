import {
  GlobeIcon,
  LaptopIcon,
  MonitorIcon,
  PencilIcon,
  PlusIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { client } from "~/api/client";
import type { SavedHost } from "~/api/types";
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
  Tip,
} from "~/components/ui/overlay";
import { Input } from "~/components/ui/primitives";
import { useT } from "~/i18n";
import {
  canOpenRemoteHost,
  isLocalDesktopShell,
  switchToLocalHost,
  switchToRemoteHost,
  syncDesktopHosts,
  useDesktopHosts,
} from "~/lib/desktopChrome";
import { cn } from "~/lib/utils";
import { addRecentHost, removeRecentHost, setHostName, usePrefs } from "~/state/prefs";
import { useStore } from "~/state/store";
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
  const hostNames = usePrefs((s) => s.hostNames);
  const [open, setOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [nameDraft, setNameDraft] = useState("");
  const [codeDraft, setCodeDraft] = useState("");
  const [savedHosts, setSavedHosts] = useState<SavedHost[]>([]);
  const [busy, setBusy] = useState(false);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [renaming, setRenaming] = useState<{ origin: string; name: string } | null>(null);
  const [statuses, setStatuses] = useState<Record<string, "checking" | "online" | "offline">>({});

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
    const hosts = [...new Set([...recentHosts, ...savedHosts.map((host) => host.address)])];
    void syncDesktopHosts(hosts);
  }, [isLocal, recentHosts, savedHosts]);

  useEffect(() => {
    if (!isLocal || connection !== "open") return;
    let alive = true;
    const load = () => {
      client()
        .request("hosts.list", {})
        .then((result) => {
          if (alive) setSavedHosts(result.hosts);
        })
        .catch(() => undefined);
    };
    load();
    const timer = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [isLocal, connection]);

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
    const saved = isLocal ? savedHosts.map((host) => host.address) : [];
    const merged = isLocal ? [...recentHosts, ...saved, ...(hostsInfo?.hosts ?? [])] : (hostsInfo?.hosts ?? []);
    return [...new Set(merged)].filter((origin) => origin !== (hostsInfo?.localOrigin ?? location.origin));
  }, [isLocal, recentHosts, savedHosts, hostsInfo?.hosts, hostsInfo?.localOrigin]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const savedAddresses = new Set(isLocal ? savedHosts.map((host) => host.address) : []);
    const targets = isLocal ? remoteHosts : [hostsInfo?.localOrigin ?? location.origin, ...remoteHosts];
    for (const origin of targets) {
      if (origin === location.origin || savedAddresses.has(origin)) continue;
      setStatuses((current) => ({ ...current, [origin]: "checking" }));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      fetch(`${origin}/api/health`, { mode: "no-cors", cache: "no-store", signal: controller.signal })
        .then(() => {
          if (alive) setStatuses((current) => ({ ...current, [origin]: "online" }));
        })
        .catch(() => {
          if (alive) setStatuses((current) => ({ ...current, [origin]: "offline" }));
        })
        .finally(() => clearTimeout(timer));
    }
    return () => {
      alive = false;
    };
  }, [open, remoteHosts, isLocal, savedHosts, hostsInfo?.localOrigin]);

  if (!hostsInfo && !canOpenRemoteHost()) return null;

  const localOrigin = hostsInfo?.localOrigin ?? location.origin;
  const activeOrigin = location.origin;
  const activeIsLocal = isLocal || activeOrigin === localOrigin;
  const localLabel = app?.hostname || hostsInfo?.localName || location.hostname || "localhost";
  const activeLabel = activeIsLocal ? localLabel : hostDisplayName(activeOrigin);
  const activeSubtitle = activeIsLocal ? t("host.local") : t("host.remote");
  const latencyText = connection === "open" ? formatLatency(latencyMs) : null;
  const waitingTotal = savedHosts.reduce((sum, host) => sum + host.activity.awaiting + host.activity.unread, 0);

  const handleSelectLocal = () => {
    setOpen(false);
    if (activeIsLocal) return;
    switchToLocalHost(false);
  };

  const handleSelectRemote = async (origin: string) => {
    setOpen(false);
    if (!activeIsLocal && origin === activeOrigin) return;
    try {
      const saved = isLocal ? savedHosts.find((host) => host.address === origin) : undefined;
      let session: string | undefined;
      if (saved) {
        await client().request("hosts.markRead", { id: saved.id }).catch(() => undefined);
        session = await client().request("hosts.session", { id: saved.id }).then((result) => result.session).catch(() => undefined);
      }
      if (isLocal) {
        addRecentHost(origin);
        await syncDesktopHosts([origin, ...remoteHosts.filter((item) => item !== origin)]);
      }
      await switchToRemoteHost(origin, session);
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
      const added = await client().request("hosts.add", {
        address: origin,
        code: codeDraft.trim(),
        name: nameDraft.trim() || null,
      });
      const session = await client().request("hosts.session", { id: added.id }).then((result) => result.session).catch(() => undefined);
      setSavedHosts((current) => [...current.filter((host) => host.address !== origin), added]);
      addRecentHost(origin);
      if (nameDraft.trim()) setHostName(origin, nameDraft);
      await syncDesktopHosts([origin, ...remoteHosts.filter((item) => item !== origin)]);
      setAddOpen(false);
      setDraft("");
      setNameDraft("");
      setCodeDraft("");
      await switchToRemoteHost(origin, session);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const handleRenameSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!renaming) return;
    const saved = isLocal ? savedHosts.find((host) => host.address === renaming.origin) : undefined;
    try {
      if (saved) {
        const renamed = await client().request("hosts.rename", { id: saved.id, name: renaming.name });
        setSavedHosts((current) => current.map((host) => (host.id === renamed.id ? renamed : host)));
      } else {
        setHostName(renaming.origin, renaming.name);
      }
      setRenaming(null);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const hostStatus = (origin: string) => {
    if (origin === activeOrigin) return connection === "open" ? "online" : "checking";
    const saved = isLocal ? savedHosts.find((host) => host.address === origin) : undefined;
    if (saved) return saved.activity.online ? "online" : "offline";
    return statuses[origin] ?? "checking";
  };

  const handleRemoveHost = async (event: React.MouseEvent, origin: string) => {
    event.stopPropagation();
    const saved = isLocal ? savedHosts.find((host) => host.address === origin) : undefined;
    if (saved) {
      try {
        await client().request("hosts.remove", { id: saved.id });
        setSavedHosts((current) => current.filter((host) => host.id !== saved.id));
      } catch (error) {
        toast.error(errorMessage(error));
        return;
      }
    }
    removeRecentHost(origin);
    await syncDesktopHosts(remoteHosts.filter((item) => item !== origin));
  };

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <Tip label={`${activeLabel} · ${activeSubtitle}`}>
          <PopoverTrigger
            type="button"
            aria-label={t("host.switch")}
            className="relative inline-flex size-8 shrink-0 cursor-pointer select-none items-center justify-center rounded-(--control-radius) text-sidebar-muted-foreground/80 outline-none transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground active:bg-sidebar-row-active data-[popup-open]:bg-sidebar-row-active data-[popup-open]:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ServerIcon className="size-4 shrink-0" />
            {waitingTotal > 0 ? (
              <span
                title={t("host.waiting", { n: waitingTotal })}
                className="absolute -top-0.5 -right-0.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-warning px-0.5 text-[9px] font-semibold tabular-nums text-warning-foreground"
              >
                {waitingTotal > 99 ? "99+" : waitingTotal}
              </span>
            ) : null}
          </PopoverTrigger>
        </Tip>
        <PopoverPopup
          side="top"
          align="start"
          sideOffset={8}
          className="w-[17rem] overflow-hidden rounded-2xl p-0"
        >
          <div className="flex flex-col gap-0.5 p-1.5">
            <button
              type="button"
              aria-current={activeIsLocal ? "true" : undefined}
              onClick={handleSelectLocal}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-start transition-colors",
                activeIsLocal
                  ? "bg-primary/12 ring-1 ring-inset ring-primary/30"
                  : "hover:bg-sidebar-row-hover",
              )}
            >
              <span
                aria-hidden
                title={
                  hostStatus(localOrigin) === "online"
                    ? t("host.online")
                    : hostStatus(localOrigin) === "offline"
                      ? t("host.offline")
                      : t("host.checking")
                }
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  hostStatus(localOrigin) === "online"
                    ? "bg-emerald-600 dark:bg-emerald-500"
                    : hostStatus(localOrigin) === "offline"
                      ? "bg-warning/80"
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
              const saved = isLocal ? savedHosts.find((host) => host.address === origin) : undefined;
              const name = saved?.name || hostNames[origin] || hostDisplayName(origin);
              const status = hostStatus(origin);
              const waiting = saved ? saved.activity.awaiting + saved.activity.unread : 0;
              return (
                <div
                  key={origin}
                  role="button"
                  tabIndex={0}
                  aria-current={active ? "true" : undefined}
                  onClick={() => void handleSelectRemote(origin)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      void handleSelectRemote(origin);
                    }
                  }}
                  className={cn(
                    "group/host flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-start transition-colors",
                    active
                      ? "bg-primary/12 ring-1 ring-inset ring-primary/30"
                      : "hover:bg-sidebar-row-hover",
                  )}
                >
                  <span
                    aria-hidden
                    title={status === "online" ? t("host.online") : status === "offline" ? t("host.offline") : t("host.checking")}
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      status === "online"
                        ? "bg-emerald-600 dark:bg-emerald-500"
                        : status === "offline"
                          ? "bg-warning/80"
                          : "bg-muted-foreground/35",
                    )}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                      <ServerIcon className="size-3.5 shrink-0 text-rose-700/80 dark:text-rose-400" />
                      <span className="truncate">{name}</span>
                      {waiting > 0 ? (
                        <span
                          title={t("host.waiting", { n: waiting })}
                          className="ms-auto inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning px-1 text-[10px] font-semibold tabular-nums text-warning-foreground"
                        >
                          {waiting}
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                      <GlobeIcon className="size-3 shrink-0" />
                      <span className="truncate font-mono">{origin}</span>
                    </span>
                  </span>
                  {active && latencyText ? (
                    <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{latencyText}</span>
                  ) : isLocal ? (
                    <span className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        aria-label={t("host.rename")}
                        onClick={(event) => {
                          event.stopPropagation();
                          setRenaming({ origin, name });
                        }}
                        className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-background/80 hover:text-foreground group-hover/host:opacity-100 focus-visible:opacity-100"
                      >
                        <PencilIcon className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label={t("host.remove")}
                        onClick={(event) => void handleRemoveHost(event, origin)}
                        className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-background/80 hover:text-foreground group-hover/host:opacity-100 focus-visible:opacity-100"
                      >
                        <XIcon className="size-3.5" />
                      </button>
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>

          <div className="flex items-center border-t border-border/60 px-1.5 py-1.5">
            <button
              type="button"
              onClick={handleOpenAdd}
              className="flex flex-1 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-sidebar-row-hover"
            >
              <PlusIcon className="size-4 text-muted-foreground" />
              <span>{t("host.add")}</span>
            </button>
          </div>
        </PopoverPopup>
      </Popover>

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogPopup className="max-w-md p-5">
          <DialogTitle>{t("host.addTitle")}</DialogTitle>
          <DialogDescription className="mt-1">{t("host.pairHint")}</DialogDescription>
          <form className="mt-4 grid gap-3" onSubmit={(event) => void handleAddSubmit(event)}>
            <Input
              autoFocus
              aria-label={t("settings.remoteProxyUrl")}
              type="url"
              autoCapitalize="none"
              spellCheck={false}
              disabled={busy}
              placeholder="https://host.example"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Input
              aria-label={t("host.name")}
              autoCapitalize="none"
              spellCheck={false}
              disabled={busy}
              placeholder={t("host.name")}
              value={nameDraft}
              onChange={(event) => setNameDraft(event.target.value)}
            />
            <Input
              aria-label={t("pair.code")}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              placeholder={t("pair.code")}
              value={codeDraft}
              onChange={(event) => setCodeDraft(event.target.value)}
            />
            <div className="flex items-center justify-end gap-2">
              <DialogClose render={<Button type="button" variant="ghost" size="sm" />}>
                {t("common.cancel")}
              </DialogClose>
              <Button type="submit" size="sm" disabled={!draft.trim() || !codeDraft.trim() || busy}>
                {t("settings.connectHost")}
              </Button>
            </div>
          </form>
        </DialogPopup>
      </Dialog>

      <Dialog open={!!renaming} onOpenChange={(next) => !next && setRenaming(null)}>
        <DialogPopup className="max-w-sm p-5">
          <DialogTitle>{t("host.renameTitle")}</DialogTitle>
          <form className="mt-4 grid gap-3" onSubmit={(event) => void handleRenameSubmit(event)}>
            <Input
              autoFocus
              aria-label={t("host.name")}
              disabled={!renaming}
              placeholder={t("host.name")}
              value={renaming?.name ?? ""}
              onChange={(event) => setRenaming((current) => (current ? { ...current, name: event.target.value } : current))}
            />
            <div className="flex items-center justify-end gap-2">
              <DialogClose render={<Button type="button" variant="ghost" size="sm" />}>
                {t("common.cancel")}
              </DialogClose>
              <Button type="submit" size="sm" disabled={!renaming?.name.trim()}>
                {t("common.save")}
              </Button>
            </div>
          </form>
        </DialogPopup>
      </Dialog>
    </>
  );
}
