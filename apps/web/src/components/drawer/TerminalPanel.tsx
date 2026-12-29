import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { RefreshCwIcon, TerminalSquareIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { client } from "~/api/client";
import type { TerminalCreateResult } from "~/api/types";
import { useT } from "~/i18n";
import { subscribeTerminal } from "~/state/terminalBus";
import { errorMessage, toast } from "~/state/toast";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger, Tip } from "../ui/overlay";

export function TerminalPanel({
  cwd,
  attachId,
  initialShell,
  initialCommand,
  persistentTab = false,
  onCreated,
  onTitleChange,
}: {
  cwd: string | null;
  attachId?: string;
  initialShell?: string;
  initialCommand?: string;
  persistentTab?: boolean;
  onCreated?: (res: TerminalCreateResult) => void;
  onTitleChange?: (title: string) => void;
}) {
  const t = useT();
  const containerRef = useRef<HTMLDivElement>(null);
  const [shells, setShells] = useState<string[]>([]);
  const [selectedShell, setSelectedShell] = useState<string>(initialShell ?? "");
  const [herdrAvailable, setHerdrAvailable] = useState(false);
  const [info, setInfo] = useState<TerminalCreateResult | null>(null);
  const [exited, setExited] = useState<number | null>(null);
  const [restartKey, setRestartKey] = useState(0);
  const onCreatedRef = useRef(onCreated);
  onCreatedRef.current = onCreated;
  const onTitleRef = useRef(onTitleChange);
  onTitleRef.current = onTitleChange;
  const initCmdRef = useRef(initialCommand);
  const genRef = useRef(0);
  const killGensRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    client()
      .request("terminal.profiles", {})
      .then((res) => {
        setShells(res.shells);
        setHerdrAvailable(res.herdrAvailable);
        if (res.shells[0]) setSelectedShell((cur) => cur || res.shells[0]!);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!cwd || !containerRef.current) return;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      theme: {
        background: "#111214",
        foreground: "#e4e4e7",
        cursor: "#e4e4e7",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);
    fit.fit();

    let disposed = false;
    const gen = ++genRef.current;
    let activeId: string | null = null;
    let activePersistent = false;
    let unsub: (() => void) | null = null;

    setExited(null);
    setInfo(null);

    const cols = Math.max(20, term.cols);
    const rows = Math.max(5, term.rows);
    const existingAttach = attachId && !attachId.startsWith("pending-") && restartKey === 0 ? attachId : null;

    client()
      .request("terminal.create", {
        cwd,
        cols,
        rows,
        shell: selectedShell || null,
        name: null,
        attachId: existingAttach,
      })
      .then((res) => {
        if (disposed) {
          const forceKill = killGensRef.current.delete(gen);
          void client()
            .request("terminal.close", { id: res.id, kill: forceKill || !(res.persistent || persistentTab) })
            .catch(() => undefined);
          return;
        }
        activeId = res.id;
        activePersistent = res.persistent;
        setInfo(res);
        unsub = subscribeTerminal(
          res.id,
          (data) => term.write(data),
          (code) => setExited(code),
        );
        const cmd = !existingAttach ? initCmdRef.current?.trim() : "";
        if (cmd) {
          initCmdRef.current = undefined;
          void client().request("terminal.input", { id: res.id, data: `${cmd}\r` }).catch(() => undefined);
        }
        onCreatedRef.current?.(res);
      })
      .catch((err) => {
        if (!disposed) {
          term.writeln(`\r\n\x1b[31m${errorMessage(err)}\x1b[0m`);
          toast.error(errorMessage(err));
        }
      });

    const inputDisp = term.onData((data) => {
      if (activeId) void client().request("terminal.input", { id: activeId, data }).catch(() => undefined);
    });
    const titleDisp = term.onTitleChange((raw) => {
      const title = raw.trim();
      if (!title || /^[^@\s]+@[^:\s]+:/.test(title) || title.startsWith("/") || title.startsWith("~")) return;
      onTitleRef.current?.(title);
    });

    const observer = new ResizeObserver(() => {
      try {
        fit.fit();
        if (activeId) {
          void client()
            .request("terminal.resize", { id: activeId, cols: Math.max(20, term.cols), rows: Math.max(5, term.rows) })
            .catch(() => undefined);
        }
      } catch {
        // ignore layout teardown
      }
    });
    observer.observe(containerRef.current);

    return () => {
      disposed = true;
      observer.disconnect();
      inputDisp.dispose();
      titleDisp.dispose();
      unsub?.();
      if (activeId) {
        // Explicit shell-switch/restart kills the previous session; normal unmount detaches persistent ones.
        const forceKill = killGensRef.current.delete(gen);
        void client()
          .request("terminal.close", { id: activeId, kill: forceKill || !(activePersistent || persistentTab) })
          .catch(() => undefined);
      }
      term.dispose();
    };
  }, [cwd, selectedShell, restartKey]);

  if (!cwd) {
    return <p className="px-4 py-8 text-center text-sm text-muted-foreground">{t("changes.noFolder")}</p>;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[#111214] text-zinc-200">
      <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-background px-2.5 py-1 text-foreground">
        <div className="flex min-w-0 items-center gap-1.5 text-xs">
          <TerminalSquareIcon className="size-3.5 text-muted-foreground" />
          <span className="truncate font-mono text-[11px]">{info?.shell || selectedShell || "Shell"}</span>
          {(info?.persistent || herdrAvailable) ? (
            <span className="rounded bg-accent px-1.5 py-0.5 text-[10px] font-medium text-foreground">
              herdr{info?.id ? ` · ${info.id}` : ""}
            </span>
          ) : null}
          {info && exited === null ? <span className="size-1.5 rounded-full bg-emerald-500" /> : null}
          {exited !== null ? <span className="text-[11px] text-muted-foreground">(exit {exited})</span> : null}
        </div>
        <div className="flex items-center gap-1">
          {shells.length > 1 ? (
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="ghost-muted">Profiles</Button>} />
              <MenuPopup align="end" className="w-44">
                {shells.map((s) => (
                  <MenuItem
                    key={s}
                    onClick={() => {
                      if (s !== selectedShell) {
                        killGensRef.current.add(genRef.current);
                        setSelectedShell(s);
                      }
                    }}
                  >
                    {s === selectedShell ? "✓ " : ""}{s}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          ) : null}
          <Tip label={t("terminal.restart")}>
            <Button
              size="icon-xs"
              variant="ghost"
              onClick={() => {
                killGensRef.current.add(genRef.current);
                setRestartKey((k) => k + 1);
              }}
            >
              <RefreshCwIcon className="size-3.5" />
            </Button>
          </Tip>
        </div>
      </div>
      <div ref={containerRef} className="min-h-0 flex-1 overflow-hidden p-1.5" />
    </div>
  );
}
