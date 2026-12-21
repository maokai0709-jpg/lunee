import { CheckIcon, SlidersHorizontalIcon } from "lucide-react";
import type { ConfigOption, ThreadUsage } from "~/api/types";
import { Menu, MenuItem, MenuPopup, MenuTrigger, Popover, PopoverPopup, PopoverTrigger, Tip } from "~/components/ui/overlay";
import { formatTokens } from "~/lib/format";
import { cn } from "~/lib/utils";
import { savePrefs, usePrefs } from "~/state/prefs";
import { composerControlClass } from "./OptionPicker";

export const CONTEXT_WINDOW_PRESETS = [
  { value: 0, label: "自动", desc: "使用模型默认上下文" },
  { value: 128_000, label: "128K", desc: "128,000 tokens" },
  { value: 200_000, label: "200K", desc: "200,000 tokens" },
  { value: 256_000, label: "256K", desc: "256,000 tokens" },
  { value: 400_000, label: "400K", desc: "400,000 tokens" },
  { value: 1_000_000, label: "1M", desc: "1,000,000 tokens" },
  { value: 2_000_000, label: "2M", desc: "2,000,000 tokens" },
] as const;

export function formatContextCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "自动";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return (Number.isInteger(m) ? m.toString() : m.toFixed(1)) + "M";
  }
  if (tokens >= 1_000) {
    return Math.round(tokens / 1_000) + "K";
  }
  return String(tokens);
}

export function inferDefaultContextWindow(modelValue?: string | null, agentId?: string | null): number {
  const m = (modelValue ?? "").toLowerCase();
  const a = (agentId ?? "").toLowerCase();
  if (m.includes("[1m]") || m.includes("1m") || m.includes("gemini") || m.includes("minimax")) {
    return 1_000_000;
  }
  if (m.includes("gpt-5") || m.includes("codex") || a === "codex") {
    return 400_000;
  }
  return 200_000;
}

export function useEffectiveContextWindow({
  threadId,
  agentId,
  options,
  usage,
}: {
  threadId?: string | null;
  agentId?: string | null;
  options: ConfigOption[];
  usage?: ThreadUsage | null;
}) {
  const byThread = usePrefs((s) => s.contextWindowByThread);
  const byAgent = usePrefs((s) => s.contextWindowByAgent);

  const modelOption = options.find((o) => o.category === "model");
  const reportedWindow = usage?.lastTurn?.contextWindow ?? usage?.total?.contextWindow ?? null;
  const threadPref = threadId ? byThread[threadId] : undefined;
  const agentPref = agentId ? byAgent[agentId] : undefined;
  const selectedOverride = threadPref ?? agentPref ?? 0;

  const inferredDefault = reportedWindow && reportedWindow > 0
    ? reportedWindow
    : inferDefaultContextWindow(modelOption?.currentValue, agentId);

  const effectiveWindow = selectedOverride > 0 ? selectedOverride : inferredDefault;

  return {
    selectedOverride,
    inferredDefault,
    effectiveWindow,
    reportedWindow,
    modelOption,
  };
}

export function ContextWindowPicker({
  threadId,
  agentId,
  options,
  usage,
  disabled,
  onOptionChange,
}: {
  threadId?: string | null;
  agentId?: string | null;
  options: ConfigOption[];
  usage?: ThreadUsage | null;
  disabled?: boolean;
  onOptionChange: (optionId: string, value: string) => void;
}) {
  const byThread = usePrefs((s) => s.contextWindowByThread);
  const byAgent = usePrefs((s) => s.contextWindowByAgent);
  const { selectedOverride, effectiveWindow, modelOption } = useEffectiveContextWindow({
    threadId,
    agentId,
    options,
    usage,
  });

  const applyChoice = (value: number) => {
    const nextThread = { ...byThread };
    const nextAgent = { ...byAgent };
    if (threadId) {
      if (value > 0) nextThread[threadId] = value;
      else delete nextThread[threadId];
    }
    if (agentId) {
      if (value > 0) nextAgent[agentId] = value;
      else delete nextAgent[agentId];
    }
    savePrefs({ contextWindowByThread: nextThread, contextWindowByAgent: nextAgent }, true);

    // Wire to native agent context option if present
    const ctxOpt = options.find(
      (o) =>
        o.category !== "model" &&
        (o.id.toLowerCase().includes("context") || o.name.toLowerCase().includes("context")),
    );
    if (ctxOpt && value > 0) {
      const compact = formatContextCompact(value).toLowerCase();
      const matched = ctxOpt.choices.find(
        (c) =>
          c.value.toLowerCase().includes(compact) ||
          c.name.toLowerCase().includes(compact) ||
          c.value === String(value),
      );
      if (matched && matched.value !== ctxOpt.currentValue) {
        onOptionChange(ctxOpt.id, matched.value);
      }
    }

    // If Claude model has a [1m] variant vs standard 200K variant, switch cleanly
    if (modelOption && (value === 1_000_000 || value === 200_000)) {
      const cur = modelOption.currentValue;
      const base = cur.replace(/\[1m\]$/i, "");
      const target = value === 1_000_000 ? base + "[1m]" : base;
      if (target !== cur && modelOption.choices.some((c) => c.value === target)) {
        onOptionChange(modelOption.id, target);
      }
    }
  };

  const buttonLabel = formatContextCompact(effectiveWindow);

  return (
    <Menu>
      <Tip label={"上下文窗口：" + buttonLabel + (selectedOverride === 0 ? "（自动）" : "")}>
        <MenuTrigger
          disabled={disabled}
          data-testid="context-window-picker"
          aria-label={"选择上下文窗口，当前 " + buttonLabel}
          className={cn(composerControlClass, "shrink-0 gap-1 px-1.5 tabular-nums")}
        >
          <SlidersHorizontalIcon className="size-3.5 opacity-75" />
          <span>{buttonLabel}</span>
        </MenuTrigger>
      </Tip>
      <MenuPopup side="top" align="start" className="w-52">
        {CONTEXT_WINDOW_PRESETS.map((preset) => {
          const active = selectedOverride === preset.value;
          const title = preset.value === 0 ? preset.label + " (" + formatContextCompact(effectiveWindow) + ")" : preset.label;
          return (
            <MenuItem
              key={preset.value}
              data-testid={"context-window-option-" + preset.value}
              onClick={() => applyChoice(preset.value)}
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-xs font-medium text-foreground">{title}</span>
                <span className="text-[11px] text-muted-foreground">{preset.desc}</span>
              </span>
              {active ? <CheckIcon className="size-3.5 shrink-0 text-primary" /> : null}
            </MenuItem>
          );
        })}
      </MenuPopup>
    </Menu>
  );
}

export function ContextRingButton({
  used,
  window,
  usage,
}: {
  used: number;
  window: number;
  usage?: ThreadUsage | null;
}) {
  const safeWindow = window > 0 ? window : 200_000;
  const safeUsed = Math.max(0, used);
  const ratio = Math.min(1, safeUsed / safeWindow);
  const percent = Math.round(ratio * 100);
  const tone = percent >= 90 ? "error" : percent >= 75 ? "warning" : "normal";
  const radius = 7;
  const circumference = 2 * Math.PI * radius;

  const last = usage?.lastTurn;
  const total = usage?.total;

  const strokeClass =
    tone === "error"
      ? "stroke-destructive"
      : tone === "warning"
        ? "stroke-warning"
        : "stroke-primary";

  const barClass =
    tone === "error"
      ? "bg-destructive"
      : tone === "warning"
        ? "bg-warning"
        : "bg-primary";

  const label = "上下文用量 " + percent + "% (" + formatTokens(safeUsed) + " / " + formatTokens(safeWindow) + ")";

  return (
    <Popover>
      <Tip label={label}>
        <PopoverTrigger
          data-testid="context-ring-indicator"
          aria-label={label}
          className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" className="shrink-0 -rotate-90">
            <circle
              cx="9"
              cy="9"
              r={radius}
              fill="none"
              strokeWidth="2"
              className="stroke-muted-foreground/30"
            />
            {ratio > 0 ? (
              <circle
                cx="9"
                cy="9"
                r={radius}
                fill="none"
                strokeWidth="2"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={circumference * (1 - ratio)}
                className={strokeClass}
              />
            ) : null}
          </svg>
        </PopoverTrigger>
      </Tip>
      <PopoverPopup
        side="top"
        align="end"
        sideOffset={8}
        data-testid="context-ring-popover"
        className="w-60 rounded-xl border border-border/80 bg-popover p-3 text-xs text-popover-foreground shadow-lg"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-foreground">上下文用量</span>
          <span className="font-semibold tabular-nums text-foreground">{percent}%</span>
        </div>
        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted-foreground/20">
          <div
            className={cn("h-full rounded-full transition-[width] duration-200", barClass)}
            style={{ width: Math.min(100, Math.max(ratio > 0 ? 2 : 0, percent)) + "%" }}
          />
        </div>
        <div className="mt-2 flex items-center justify-between text-muted-foreground tabular-nums">
          <span>当前 / 上限</span>
          <span className="font-medium text-foreground">
            {formatTokens(safeUsed)} / {formatTokens(safeWindow)}
          </span>
        </div>
        {last && (last.input != null || last.output != null || last.cachedInput != null) ? (
          <div className="mt-2 space-y-1 border-t border-border/60 pt-2 text-[11px] text-muted-foreground tabular-nums">
            {last.input != null ? (
              <div className="flex items-center justify-between">
                <span>本轮输入</span>
                <span className="text-foreground">{formatTokens(last.input)}</span>
              </div>
            ) : null}
            {last.cachedInput != null && last.cachedInput > 0 ? (
              <div className="flex items-center justify-between">
                <span>缓存命中</span>
                <span className="text-foreground">{formatTokens(last.cachedInput)}</span>
              </div>
            ) : null}
            {last.output != null ? (
              <div className="flex items-center justify-between">
                <span>本轮输出</span>
                <span className="text-foreground">{formatTokens(last.output)}</span>
              </div>
            ) : null}
          </div>
        ) : total && (total.input != null || total.output != null) ? (
          <div className="mt-2 space-y-1 border-t border-border/60 pt-2 text-[11px] text-muted-foreground tabular-nums">
            {total.input != null ? (
              <div className="flex items-center justify-between">
                <span>累计输入</span>
                <span className="text-foreground">{formatTokens(total.input)}</span>
              </div>
            ) : null}
            {total.output != null ? (
              <div className="flex items-center justify-between">
                <span>累计输出</span>
                <span className="text-foreground">{formatTokens(total.output)}</span>
              </div>
            ) : null}
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
