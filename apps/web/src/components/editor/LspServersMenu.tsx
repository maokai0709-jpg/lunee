import { DownloadIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { client } from "~/api/client";
import type { LspServerInfo } from "~/api/bindings/LspServerInfo";
import { useT } from "~/i18n";
import { errorMessage, toast } from "~/state/toast";
import { Spinner } from "../ui/primitives";

let activeInstallStartedAt: number | null = null;

function currentInstallElapsed(): number {
  return activeInstallStartedAt !== null ? Math.max(0, Math.floor((Date.now() - activeInstallStartedAt) / 1000)) : 0;
}

export function LspServersMenu({
  cwd,
  onClose,
  onServerChanged,
}: {
  cwd: string;
  onClose: () => void;
  onServerChanged: (language: string, installed: boolean) => void;
}) {
  const t = useT();
  const [servers, setServers] = useState<LspServerInfo[] | null>(null);
  const [busyLang, setBusyLang] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState<number>(() => currentInstallElapsed());
  const rootRef = useRef<HTMLDivElement>(null);

  const fetchServers = useRef(async () => {
    const res = await client().request("lsp.servers", { cwd });
    return res.servers;
  });
  fetchServers.current = async () => {
    const res = await client().request("lsp.servers", { cwd });
    return res.servers;
  };

  useEffect(() => {
    let alive = true;
    fetchServers
      .current()
      .then((list) => {
        if (alive) setServers(list);
      })
      .catch((err: unknown) => {
        if (alive) toast.error(errorMessage(err));
      });
    return () => {
      alive = false;
    };
  }, [cwd]);

  const serverInstalling = servers?.some((s) => s.installing) ?? false;
  const anyInstalling = busyLang !== null || serverInstalling;

  useEffect(() => {
    if (!anyInstalling) {
      if (servers !== null) activeInstallStartedAt = null;
      return;
    }
    if (activeInstallStartedAt === null) activeInstallStartedAt = Date.now();
    const tick = window.setInterval(() => {
      setElapsedSec(currentInstallElapsed());
    }, 1000);
    return () => window.clearInterval(tick);
  }, [anyInstalling, servers]);

  useEffect(() => {
    if (!serverInstalling) return;
    let alive = true;
    const poll = window.setInterval(() => {
      fetchServers
        .current()
        .then((list) => {
          if (alive) setServers(list);
        })
        .catch(() => {});
    }, 1500);
    return () => {
      alive = false;
      window.clearInterval(poll);
    };
  }, [serverInstalling]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        onClose();
      }
    };
    const onDown = (ev: PointerEvent) => {
      if (!(ev.target instanceof Element)) return;
      if (rootRef.current?.contains(ev.target) || ev.target.closest("[data-lsp-menu-trigger]")) return;
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onDown, true);
    };
  }, [onClose]);

  const act = async (server: LspServerInfo, install: boolean) => {
    activeInstallStartedAt = Date.now();
    setBusyLang(server.language);
    setElapsedSec(0);
    try {
      const res = await client().request(install ? "lsp.install" : "lsp.uninstall", { language: server.language });
      setServers(res.servers);
      const updated = res.servers.find((s) => s.language === server.language);
      if (install && updated && !updated.available) {
        toast.error(t("editor.lsp.unavailable"));
      } else {
        toast.success(`${install ? t("editor.lspInstalled") : t("editor.lspUninstalled")}: ${server.language}`);
        onServerChanged(server.language, install);
      }
    } catch (err) {
      toast.error(errorMessage(err));
      fetchServers
        .current()
        .then((list) => setServers(list))
        .catch(() => {});
    } finally {
      activeInstallStartedAt = null;
      setBusyLang(null);
      setElapsedSec(0);
    }
  };

  return (
    <div
      ref={rootRef}
      role="region"
      aria-label={t("editor.lspManage")}
      className="absolute right-0 top-full z-40 mt-1.5 max-h-[70vh] w-80 overflow-y-auto rounded-xl border bg-popover p-2 text-popover-foreground shadow-xl"
    >
      <div className="px-2 pb-1.5 pt-0.5 text-xs font-medium">{t("editor.lspManage")}</div>
      <p className="px-2 pb-2 text-[11px] leading-snug text-muted-foreground">{t("editor.lspBasicHint")}</p>
      {!servers ? (
        <div className="flex justify-center py-4">
          <Spinner className="text-muted-foreground" />
        </div>
      ) : (
        <div className="space-y-0.5">
          {servers.map((server) => {
            const isTsBuiltin = server.language === "typescript" || server.language === "javascript";
            const busy = !isTsBuiltin && (busyLang === server.language || server.installing);
            return (
              <div key={server.language} className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-accent/40">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={`size-1.5 shrink-0 rounded-full ${isTsBuiltin || server.available ? "bg-emerald-500" : "bg-muted-foreground/40"}`}
                  />
                  <div className="min-w-0">
                    <div className="truncate text-xs font-medium">{server.language}</div>
                    <div className="truncate font-mono text-[10px] text-muted-foreground">{server.command}</div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {busy ? (
                    <span className="inline-flex items-center gap-1 text-[11px] tabular-nums text-muted-foreground">
                      <Spinner className="size-3" />
                      {t("editor.lspInstalling")}
                      {elapsedSec > 0 ? ` ${elapsedSec}s` : ""}
                    </span>
                  ) : null}
                  {isTsBuiltin ? (
                    <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-success-foreground">
                      {t("editor.lspBuiltin")}
                    </span>
                  ) : null}
                  {!isTsBuiltin && !busy && server.installable && !server.available ? (
                    <button
                      type="button"
                      onClick={() => void act(server, true)}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] hover:bg-accent"
                    >
                      <DownloadIcon className="size-3" />
                      {t("editor.lspInstall")}
                    </button>
                  ) : null}
                  {!isTsBuiltin && !busy && server.managed && server.available ? (
                    <button
                      type="button"
                      onClick={() => void act(server, false)}
                      aria-label={`${t("editor.lspUninstall")} ${server.language}`}
                      title={t("editor.lspUninstall")}
                      className="inline-flex cursor-pointer items-center rounded-md border p-1 text-muted-foreground hover:text-destructive-foreground"
                    >
                      <Trash2Icon className="size-3" />
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
