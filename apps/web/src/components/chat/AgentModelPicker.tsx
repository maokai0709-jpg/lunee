import { ChevronDownIcon, RefreshCwIcon, SearchIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { AgentInfo, ConfigOption } from "~/api/types";
type ConfigChoice = ConfigOption["choices"][number];
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import {
  agentOptionsCacheKey,
  loadAgentOptions,
  prefetchAgentsOptions,
  useAllCachedAgentOptions,
} from "~/state/agentOptionsCache";
import { useStore } from "~/state/store";
import { AgentIcon } from "../AgentIcon";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/overlay";
import { Spinner } from "../ui/primitives";
import { extractMultiplier, isLegacyModel, readable } from "./optionChoices";
import { composerControlClass } from "./OptionPicker";

export interface AgentModelSelection {
  agentId: string;
  modelOptionId?: string;
  modelValue?: string;
  modelLabel?: string;
}

interface SearchRow {
  key: string;
  agent: AgentInfo;
  modelOptionId?: string;
  choice: ConfigChoice | null;
  displayName: string;
  subtitle: string | null;
  multiplier: string | null;
}

function cleanModelName(choice: ConfigChoice): string {
  const raw = choice.name.trim();
  if (raw) return readable({ name: raw, value: choice.value });
  const parts = choice.value.split("/");
  return parts[parts.length - 1] || choice.value;
}

export function AgentModelPicker({
  agents,
  activeAgentId,
  activeModelOption,
  activeModelValue,
  activeModelLabel,
  cwd,
  disabled,
  switchedBadge,
  onSelect,
}: {
  agents: AgentInfo[];
  activeAgentId: string | null;
  activeModelOption?: ConfigOption;
  activeModelValue?: string;
  activeModelLabel?: string;
  cwd?: string | null;
  disabled?: boolean;
  switchedBadge?: boolean;
  onSelect: (selection: AgentModelSelection) => void;
}) {
  const t = useT();
  const optionsRevision = useStore((s) => s.optionsRevision);
  const cache = useAllCachedAgentOptions();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [focusedAgentId, setFocusedAgentId] = useState<string | null>(activeAgentId);
  const [highlightIndex, setHighlightIndex] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  const visibleAgents = useMemo(() => {
    const installed = agents.filter((a) => a.installed && !a.error);
    const list = installed.length > 0 ? installed : agents;
    if (activeAgentId && !list.some((a) => a.id === activeAgentId)) {
      const current = agents.find((a) => a.id === activeAgentId);
      if (current) return [current, ...list];
    }
    return list;
  }, [agents, activeAgentId]);

  useEffect(() => {
    if (!open) return;
    setFocusedAgentId(activeAgentId ?? visibleAgents[0]?.id ?? null);
    setQuery("");
    setHighlightIndex(0);
    prefetchAgentsOptions(visibleAgents, cwd, optionsRevision);
  }, [open, activeAgentId, visibleAgents, cwd, optionsRevision]);

  const focusedAgent =
    visibleAgents.find((a) => a.id === focusedAgentId) ??
    visibleAgents.find((a) => a.id === activeAgentId) ??
    visibleAgents[0] ??
    null;

  const activeAgent =
    visibleAgents.find((a) => a.id === activeAgentId) ??
    agents.find((a) => a.id === activeAgentId) ??
    null;

  const modelOptionFor = (agentId: string): ConfigOption | undefined => {
    if (agentId === activeAgentId && activeModelOption && activeModelOption.choices.length > 0) {
      return activeModelOption;
    }
    const cached = cache[agentOptionsCacheKey(agentId, cwd)];
    return cached?.options.find((o) => o.category === "model");
  };

  const focusedCache = focusedAgent ? cache[agentOptionsCacheKey(focusedAgent.id, cwd)] : undefined;
  const focusedModelOption = focusedAgent ? modelOptionFor(focusedAgent.id) : undefined;
  const focusedCanPrepare =
    !!focusedAgent &&
    focusedAgent.installed &&
    !focusedAgent.error &&
    focusedAgent.auth.state !== "required";

  const trimmedQuery = query.trim().toLowerCase();
  const searching = trimmedQuery.length > 0;

  const rows: SearchRow[] = useMemo(() => {
    if (searching) {
      const out: SearchRow[] = [];
      for (const agent of visibleAgents) {
        const opt = modelOptionFor(agent.id);
        const agentMatches =
          agent.name.toLowerCase().includes(trimmedQuery) || agent.id.toLowerCase().includes(trimmedQuery);
        if (opt && opt.choices.length > 0) {
          for (const choice of opt.choices) {
            const label = cleanModelName(choice);
            const hay = (agent.name + " " + agent.id + " " + label + " " + choice.value + " " + (choice.description ?? "")).toLowerCase();
            if (hay.includes(trimmedQuery)) {
              const multiplier = extractMultiplier(choice.description, choice.name);
              const desc = choice.description && choice.description !== multiplier ? choice.description : null;
              out.push({
                key: agent.id + "::" + choice.value,
                agent,
                modelOptionId: opt.id,
                choice,
                displayName: label,
                subtitle: choice.value !== label ? choice.value : desc,
                multiplier,
              });
            }
          }
        } else if (agentMatches) {
          out.push({
            key: agent.id + "::default",
            agent,
            choice: null,
            displayName: agent.name,
            subtitle: t("agentModelPicker.defaultModel"),
            multiplier: null,
          });
        }
      }
      return out;
    }

    if (!focusedAgent) return [];
    const opt = focusedModelOption;
    if (opt && opt.choices.length > 0) {
      return opt.choices.map((choice) => {
        const label = cleanModelName(choice);
        const multiplier = extractMultiplier(choice.description, choice.name);
        const desc = choice.description && choice.description !== multiplier ? choice.description : null;
        return {
          key: focusedAgent.id + "::" + choice.value,
          agent: focusedAgent,
          modelOptionId: opt.id,
          choice,
          displayName: label,
          subtitle: choice.value !== label ? choice.value : desc,
          multiplier,
        };
      });
    }
    return [
      {
        key: focusedAgent.id + "::default",
        agent: focusedAgent,
        choice: null,
        displayName: focusedAgent.name,
        subtitle: t("agentModelPicker.defaultModel"),
        multiplier: null,
      },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching, trimmedQuery, visibleAgents, focusedAgent, focusedModelOption, cache, activeAgentId, activeModelOption, t]);

  useEffect(() => {
    if (!open) return;
    const selectedIdx = rows.findIndex(
      (r) =>
        r.agent.id === activeAgentId &&
        (r.choice ? r.choice.value === (activeModelValue ?? activeModelOption?.currentValue) : !activeModelValue),
    );
    setHighlightIndex(selectedIdx >= 0 ? selectedIdx : 0);
  }, [open, focusedAgentId, trimmedQuery, rows.length]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>("[data-row-index=\"" + highlightIndex + "\"]");
    el?.scrollIntoView({ block: "nearest" });
  }, [open, highlightIndex]);

  const pickRow = (row: SearchRow) => {
    onSelect({
      agentId: row.agent.id,
      modelOptionId: row.modelOptionId,
      modelValue: row.choice?.value,
      modelLabel: row.choice ? row.displayName : undefined,
    });
    setOpen(false);
  };

  const triggerLabel = useMemo(() => {
    if (activeModelLabel) return activeModelLabel;
    const val = activeModelValue ?? activeModelOption?.currentValue;
    if (val && activeModelOption) {
      const found = activeModelOption.choices.find((c) => c.value === val);
      if (found) return cleanModelName(found);
      return val;
    }
    if (activeAgent) return activeAgent.name;
    return t("composer.agent");
  }, [activeModelLabel, activeModelValue, activeModelOption, activeAgent, t]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={disabled || visibleAgents.length === 0}
        aria-label={t("option.model")}
        data-agent-model-picker-trigger
        title={activeAgent ? activeAgent.name + " · " + triggerLabel : triggerLabel}
        className={cn(
          composerControlClass,
          "min-w-0 max-w-full shrink",
          switchedBadge && "bg-primary/10 text-primary hover:bg-primary/15",
        )}
      >
        {activeAgent ? <AgentIcon agentId={activeAgent.id} className="size-3.5 shrink-0" /> : null}
        <span className="min-w-0 truncate">{triggerLabel}</span>
        <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        align="start"
        initialFocus={searchRef}
        data-agent-model-picker-popup
        className="w-[min(36rem,calc(100vw-2rem))] overflow-hidden p-0"
      >
        <div className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={searchRef}
            type="text"
            value={query}
            data-agent-model-search
            onChange={(event) => {
              setQuery(event.target.value);
              setHighlightIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setHighlightIndex((i) => Math.min(rows.length - 1, i + 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setHighlightIndex((i) => Math.max(0, i - 1));
              } else if (event.key === "Enter" && rows[highlightIndex]) {
                event.preventDefault();
                pickRow(rows[highlightIndex]!);
              }
            }}
            placeholder={t("modelPicker.search")}
            aria-label={t("modelPicker.search")}
            aria-controls={listboxId}
            aria-expanded={open}
            aria-activedescendant={rows[highlightIndex] ? `${listboxId}-opt-${highlightIndex}` : undefined}
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-placeholder"
          />
          {query ? (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                searchRef.current?.focus();
              }}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              ×
            </button>
          ) : null}
        </div>
        <div className="flex h-80 min-h-0">
          <div
            role="tablist"
            aria-label={t("settings.agents")}
            data-agent-model-agents
            className="flex w-44 shrink-0 flex-col gap-0.5 overflow-y-auto border-e border-border/60 p-1.5"
          >
            {visibleAgents.map((agent) => {
              const isFocused = !searching && focusedAgent?.id === agent.id;
              const isCurrent = agent.id === activeAgentId;
              return (
                <button
                  key={agent.id}
                  type="button"
                  role="tab"
                  aria-selected={isFocused}
                  data-agent-tab={agent.id}
                  onClick={() => {
                    setQuery("");
                    setFocusedAgentId(agent.id);
                    setHighlightIndex(0);
                    void loadAgentOptions(agent.id, cwd, { revision: optionsRevision[agent.id] ?? 0 });
                  }}
                  className={cn(
                    "flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors",
                    isFocused
                      ? "bg-accent font-medium text-foreground"
                      : "text-muted-foreground hover:bg-accent/55 hover:text-foreground",
                  )}
                >
                  <AgentIcon agentId={agent.id} className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                  {isCurrent ? <span className="size-1.5 shrink-0 rounded-full bg-primary" /> : null}
                </button>
              );
            })}
          </div>
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {!searching && focusedAgent ? (
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/40 px-3 py-2">
                <span className="truncate text-xs font-medium text-foreground">{focusedAgent.name}</span>
                <div className="flex items-center gap-1.5">
                  {focusedCache?.loading ? <Spinner className="size-3.5 text-muted-foreground" /> : null}
                  {focusedCanPrepare && !focusedCache?.loading ? (
                    <button
                      type="button"
                      title={t("composer.loadOptions")}
                      aria-label={t("composer.loadOptions")}
                      onClick={() =>
                        void loadAgentOptions(focusedAgent.id, cwd, {
                          prepare: true,
                          force: true,
                          revision: optionsRevision[focusedAgent.id] ?? 0,
                        })
                      }
                      className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <RefreshCwIcon className="size-3.5" />
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            <div
              ref={listRef}
              id={listboxId}
              role="listbox"
              aria-label={focusedAgent?.name ?? t("modelPicker.search")}
              data-agent-model-list
              className="min-w-0 flex-1 overflow-y-auto p-1.5"
            >
              {rows.length === 0 ? (
                <div className="px-2.5 py-2 text-sm text-muted-foreground">{t("palette.empty")}</div>
              ) : (
                rows.map((row, index) => {
                  const isSelected =
                    row.agent.id === activeAgentId &&
                    (row.choice
                      ? row.choice.value === (activeModelValue ?? activeModelOption?.currentValue)
                      : !activeModelValue);
                  return (
                    <button
                      key={row.key}
                      id={`${listboxId}-opt-${index}`}
                      type="button"
                      role="option"
                      aria-selected={index === highlightIndex}
                      data-current={isSelected ? "true" : undefined}
                      data-row-index={index}
                      data-model-row={row.choice?.value ?? "default"}
                      data-row-agent={row.agent.id}
                      title={row.subtitle ? row.displayName + " — " + row.subtitle : row.displayName}
                      onMouseMove={() => setHighlightIndex(index)}
                      onClick={() => pickRow(row)}
                      className={cn(
                        "flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors",
                        isSelected
                          ? index === highlightIndex
                            ? "bg-primary/16 font-medium ring-1 ring-inset ring-primary/30"
                            : "bg-primary/12 font-medium ring-1 ring-inset ring-primary/25"
                          : index === highlightIndex && "bg-accent",
                      )}
                    >
                      <AgentIcon agentId={row.agent.id} className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">
                        <span className="text-foreground">{row.displayName}</span>
                        {row.subtitle ? (
                          <span className="ms-1.5 font-mono text-[11px] text-muted-foreground/80">
                            {row.subtitle}
                          </span>
                        ) : null}
                      </span>
                      {row.choice && isLegacyModel(row.choice.description, row.displayName) ? (
                        <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {t("modelPicker.legacy")}
                        </span>
                      ) : null}
                      {row.multiplier ? (
                        <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                          {row.multiplier}
                        </span>
                      ) : null}
                      {searching ? (
                        <span className="max-w-24 shrink-0 truncate rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          {row.agent.name}
                        </span>
                      ) : null}
                    </button>
                  );
                })
              )}
              {!searching && focusedAgent && focusedCache?.needsSession && focusedCanPrepare && !focusedModelOption?.choices.length ? (
                <div className="mt-1 px-2 py-1">
                  <button
                    type="button"
                    onClick={() =>
                      void loadAgentOptions(focusedAgent.id, cwd, {
                        prepare: true,
                        force: true,
                        revision: optionsRevision[focusedAgent.id] ?? 0,
                      })
                    }
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border/70 px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <RefreshCwIcon className="size-3" />
                    {t("composer.loadOptions")}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
