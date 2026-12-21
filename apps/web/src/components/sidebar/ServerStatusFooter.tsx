import { ArrowDownIcon, ArrowUpIcon, CpuIcon, HardDriveIcon, MemoryStickIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { SystemMetrics } from "~/api/bindings/SystemMetrics";
import { client } from "~/api/client";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/overlay";
import { cn } from "~/lib/utils";
import { useStore } from "~/state/store";

const POLL_MS = 2500;
const SPARK_SLOTS = 48;
const RAM_SEGMENTS = 60;

function formatBytesBin(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  const decimals = value >= 100 ? 0 : 1;
  return value.toFixed(decimals) + " " + units[idx];
}

function formatRateBin(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0 B/s";
  const units = ["B/s", "KiB/s", "MiB/s", "GiB/s"];
  let value = bytesPerSec;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  const decimals = idx === 0 || value >= 100 ? 0 : 1;
  return value.toFixed(decimals) + " " + units[idx];
}

function formatUptime(secs: number): string {
  if (!Number.isFinite(secs) || secs <= 0) return "0m";
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  if (days > 0) return days + "d " + hours + "h";
  if (hours > 0) return hours + "h " + mins + "m";
  return mins + "m";
}

function formatPct(pct: number, whole = false): string {
  if (!Number.isFinite(pct) || pct <= 0) return whole ? "0%" : "0.0%";
  if (whole || pct >= 10) return Math.round(pct) + "%";
  return pct.toFixed(1) + "%";
}

function Sparkline({
  values,
  maxValue,
  barClassName,
}: {
  values: number[];
  maxValue?: number;
  barClassName?: string;
}) {
  const padded = new Array<number>(SPARK_SLOTS).fill(0);
  const start = Math.max(0, SPARK_SLOTS - values.length);
  const slice = values.slice(-SPARK_SLOTS);
  for (let i = 0; i < slice.length; i++) {
    padded[start + i] = Math.max(0, slice[i] ?? 0);
  }
  const peak = maxValue ?? Math.max(1, ...padded);

  return (
    <div className="mt-1.5 flex h-6 items-end gap-[2px] border-b border-border/50 pb-[1px]" aria-hidden="true">
      {padded.map((v, idx) => {
        const ratio = peak > 0 ? Math.min(1, v / peak) : 0;
        const heightPct = v > 0 ? Math.max(8, Math.round(ratio * 100)) : 5;
        return (
          <span
            key={idx}
            className={cn(
              "min-w-0 flex-1 rounded-t-[1px] transition-[height] duration-200",
              v > 0 ? (barClassName ?? "bg-primary/65") : "bg-muted-foreground/25",
            )}
            style={{ height: heightPct + "%" }}
          />
        );
      })}
    </div>
  );
}

function SegmentedBar({ percent }: { percent: number }) {
  const filled = Math.round((Math.min(100, Math.max(0, percent)) / 100) * RAM_SEGMENTS);
  return (
    <div className="mt-1.5 flex h-3.5 items-stretch gap-[2px]" aria-hidden="true">
      {Array.from({ length: RAM_SEGMENTS }).map((_, idx) => (
        <span
          key={idx}
          className={cn(
            "min-w-0 flex-1 rounded-[1px]",
            idx < filled ? "bg-muted-foreground/75" : "bg-muted-foreground/20",
          )}
        />
      ))}
    </div>
  );
}

export function ServerStatusFooter() {
  const connection = useStore((s) => s.connection);
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (connection !== "open") return;
    let alive = true;
    const fetchMetrics = () => {
      if (document.visibilityState === "hidden") return;
      client()
        .request("system.metrics", {})
        .then((next) => {
          if (alive) setMetrics(next);
        })
        .catch(() => {
          // Ignore transient polling failures
        });
    };
    fetchMetrics();
    const timer = window.setInterval(fetchMetrics, POLL_MS);
    const onVis = () => {
      if (document.visibilityState === "visible") fetchMetrics();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [connection]);

  useEffect(() => {
    if (!open || connection !== "open") return;
    let alive = true;
    client()
      .request("system.metrics", {})
      .then((next) => {
        if (alive) setMetrics(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [open, connection]);

  if (!metrics) return null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid="server-status-trigger"
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-(--control-radius) px-2.5 py-1.5 text-xs text-sidebar-muted-foreground outline-none transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        aria-label={metrics.hostname + " CPU " + formatPct(metrics.cpuPercent) + " RAM " + formatPct(metrics.memPercent, true) + " Disk " + formatPct(metrics.diskPercent)}
      >
        <span className="inline-flex items-center gap-1.5 tabular-nums">
          <CpuIcon className="size-3.5 shrink-0 opacity-75" />
          <span className="font-medium text-sidebar-foreground/90">{formatPct(metrics.cpuPercent)}</span>
        </span>
        <span className="inline-flex items-center gap-1.5 tabular-nums">
          <MemoryStickIcon className="size-3.5 shrink-0 opacity-75" />
          <span className="font-medium text-sidebar-foreground/90">{formatPct(metrics.memPercent, true)}</span>
        </span>
        <span className="inline-flex items-center gap-1.5 tabular-nums">
          <HardDriveIcon className="size-3.5 shrink-0 opacity-75" />
          <span className="font-medium text-sidebar-foreground/90">{formatPct(metrics.diskPercent)}</span>
        </span>
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        align="start"
        sideOffset={8}
        data-testid="server-status-popover"
        className="w-[304px] max-w-[calc(100vw-1.5rem)] rounded-xl border border-border/80 bg-popover p-3.5 text-popover-foreground shadow-lg"
      >
        <div className="mb-3">
          <div className="text-sm font-semibold tracking-tight text-foreground">{metrics.hostname}</div>
          <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            up {formatUptime(metrics.uptimeSecs)} · load {metrics.loadAvg.map((v) => v.toFixed(2)).join(" ")}
          </div>
        </div>

        <div className="space-y-3 text-xs">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <CpuIcon className="size-3.5 shrink-0" />
                <span>CPU · {metrics.cpuCores} cores</span>
              </span>
              <span className="font-medium text-foreground tabular-nums">{formatPct(metrics.cpuPercent)}</span>
            </div>
            <Sparkline values={metrics.cpuHistory} maxValue={100} barClassName="bg-muted-foreground/75" />
          </div>

          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <MemoryStickIcon className="size-3.5 shrink-0" />
                <span className="tabular-nums">
                  RAM · {formatBytesBin(metrics.memUsedBytes)} / {formatBytesBin(metrics.memTotalBytes)}
                </span>
              </span>
              <span className="font-medium text-foreground tabular-nums">{formatPct(metrics.memPercent, true)}</span>
            </div>
            <SegmentedBar percent={metrics.memPercent} />
          </div>

          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <ArrowDownIcon className="size-3.5 shrink-0" />
                <span>Download</span>
              </span>
              <span className="font-medium text-foreground tabular-nums">{formatRateBin(metrics.netRxBytesPerSec)}</span>
            </div>
            <Sparkline values={metrics.netRxHistory} barClassName="bg-primary/70" />
          </div>

          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <ArrowUpIcon className="size-3.5 shrink-0" />
                <span>Upload</span>
              </span>
              <span className="font-medium text-foreground tabular-nums">{formatRateBin(metrics.netTxBytesPerSec)}</span>
            </div>
            <Sparkline values={metrics.netTxHistory} barClassName="bg-primary/70" />
          </div>

          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <HardDriveIcon className="size-3.5 shrink-0" />
                <span className="tabular-nums">
                  Disk · {formatBytesBin(metrics.diskUsedBytes)} / {formatBytesBin(metrics.diskTotalBytes)}
                </span>
              </span>
              <span className="font-medium text-foreground tabular-nums">{formatPct(metrics.diskPercent)}</span>
            </div>
            {metrics.mounts.length > 0 ? (
              <div className="mt-2 space-y-2 ps-5">
                {metrics.mounts.map((m) => (
                  <div key={m.mountPoint}>
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="min-w-0 truncate font-medium text-foreground" title={m.mountPoint}>
                        {m.mountPoint}
                      </span>
                      <span className="shrink-0 text-muted-foreground tabular-nums">
                        {formatBytesBin(m.usedBytes)} / {formatBytesBin(m.totalBytes)} ·{" "}
                        <span className="font-medium text-foreground">{formatPct(m.usedPercent)}</span>
                      </span>
                    </div>
                    <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-muted-foreground/20">
                      <div
                        className="h-full rounded-full bg-muted-foreground/75 transition-[width] duration-300"
                        style={{ width: Math.min(100, Math.max(1, m.usedPercent)) + "%" }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
