import {
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldIcon,
  ShieldOffIcon,
  StarIcon,
} from "lucide-react";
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
import { actions, useStore } from "~/state/store";
import { AgentIcon } from "../AgentIcon";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
  Popover,
  PopoverPopup,
  PopoverTrigger,
} from "../ui/overlay";
import { Spinner } from "../ui/primitives";
import { extractMultiplier, isDangerChoice, isLegacyModel, optionText, readable } from "./optionChoices";
import { composerControlClass } from "./OptionPicker";

const FAVORITES_KEY = "lunee:favoriteModels";
const MAX_FAVORITES = 50;
const FAVORITES_TAB = "__favorites__";

export interface AgentModelSelection {
  agentId: string;
  modelOptionId?: string;
  modelValue?: string;
  modelLabel?: string;
  optionChanges?: Record<string, string>;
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

function shortModelName(name: string): string {
  const stripped = name.replace(/^(?:Gemini|Claude|OpenAI)\s+/i, "").trim();
  return stripped || name;
}

function readFavorites(): string[] {
  try {
    const raw = window.localStorage.getItem(FAVORITES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string").slice(0, MAX_FAVORITES);
  } catch {
    return [];
  }
}

function writeFavorites(next: string[]): void {
  try {
    window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(next.slice(0, MAX_FAVORITES)));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

function OptionMenuRow({
  option,
  value,
  onChange,
}: {
  option: ConfigOption;
  value: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const label = optionText(t, option.name);
  const currentChoice = option.choices.find((choice) => choice.value === value);
  const currentLabel = currentChoice ? optionText(t, readable(currentChoice)) : value;
  const danger = !!currentChoice && isDangerChoice(option, currentChoice);

  return (
    <Menu modal={false}>
      <MenuTrigger
        aria-label={`${label}: ${currentLabel}`}
        className="flex min-h-10 w-full shrink-0 cursor-pointer items-center gap-2 rounded-md px-2.5 py-1 text-left text-[13px] outline-none transition-colors hover:bg-accent focus-visible:bg-accent data-popup-open:bg-accent"
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[11px] text-muted-foreground">{label}</span>
          <span className={cn("truncate", danger ? "text-warning-foreground" : "text-foreground")}>
            {currentLabel}
          </span>
        </span>
        <ChevronRightIcon className="-me-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      </MenuTrigger>
      <MenuPopup side="right" align="start" sideOffset={6} className="max-w-72">
        <MenuRadioGroup
          value={value}
          onValueChange={(next) => {
            const str = String(next);
            if (str !== value) onChange(str);
          }}
        >
          {option.choices.map((choice) => {
            const choiceDanger = isDangerChoice(option, choice);
            return (
              <MenuRadioItem key={choice.value} value={choice.value} closeOnClick>
                <span className="flex min-w-0 flex-col">
                  <span className={cn("truncate", choiceDanger && "text-warning-foreground")}>
                    {optionText(t, readable(choice))}
                  </span>
                  {choice.description ? (
                    <span className="line-clamp-2 text-xs text-muted-foreground">
                      {optionText(t, choice.description)}
                    </span>
                  ) : null}
                </span>
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function FooterModeMenu({
  option,
  value,
  onChange,
}: {
  option: ConfigOption;
  value: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const label = optionText(t, option.name);
  const currentChoice = option.choices.find((choice) => choice.value === value);
  const currentLabel = currentChoice ? optionText(t, readable(currentChoice)) : label;
  const danger = !!currentChoice && isDangerChoice(option, currentChoice);
  const Icon = danger ? ShieldOffIcon : ShieldIcon;

  return (
    <Menu modal={false}>
      <MenuTrigger
        data-model-picker-permissions-trigger
        aria-label={`${label}: ${currentLabel}`}
        title={label}
        className={cn(
          "flex h-7 max-w-44 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs outline-none transition-colors hover:bg-foreground/[0.08] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-foreground/[0.08]",
          danger ? "text-warning-foreground" : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{currentLabel}</span>
        <ChevronUpIcon className="size-3 shrink-0 opacity-75" aria-hidden />
      </MenuTrigger>
      <MenuPopup side="top" align="end" sideOffset={6} className="max-w-72">
        <MenuRadioGroup
          value={value}
          onValueChange={(next) => {
            const str = String(next);
            if (str !== value) onChange(str);
          }}
        >
          {option.choices.map((choice) => {
            const choiceDanger = isDangerChoice(option, choice);
            const ChoiceIcon = choiceDanger ? ShieldOffIcon : ShieldIcon;
            return (
              <MenuRadioItem key={choice.value} value={choice.value} closeOnClick>
                <ChoiceIcon
                  className={cn("size-3.5 shrink-0", choiceDanger ? "text-warning-foreground" : "text-muted-foreground")}
                  aria-hidden
                />
                <span className="flex min-w-0 flex-col">
                  <span className={cn("truncate", choiceDanger && "text-warning-foreground")}>
                    {optionText(t, readable(choice))}
                  </span>
                  {choice.description ? (
                    <span className="line-clamp-2 text-xs text-muted-foreground">
                      {optionText(t, choice.description)}
                    </span>
                  ) : null}
                </span>
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

export function AgentModelPicker({
  agents,
  activeAgentId,
  activeOptions,
  activeOptionsLoading,
  activeOptionsError,
  onRetryActiveOptions,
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
  activeOptions?: ConfigOption[];
  activeOptionsLoading?: boolean;
  activeOptionsError?: string | null;
  onRetryActiveOptions?: () => void;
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
  const [focusedTab, setFocusedTab] = useState<string>(activeAgentId ?? FAVORITES_TAB);
  const [highlightIndex, setHighlightIndex] = useState(0);
  const [favorites, setFavorites] = useState<string[]>(readFavorites);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const wasOpenRef = useRef(false);
  const scrollToHighlightRef = useRef(false);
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
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) return;
    if (opening) {
      setFocusedTab(activeAgentId ?? visibleAgents[0]?.id ?? FAVORITES_TAB);
      setQuery("");
      setHighlightIndex(0);
      setFavorites(readFavorites());
      scrollToHighlightRef.current = true;
    }
    prefetchAgentsOptions(visibleAgents, cwd, optionsRevision);
  }, [open, activeAgentId, visibleAgents, cwd, optionsRevision]);

  const showingFavorites = focusedTab === FAVORITES_TAB;
  const focusedAgent = showingFavorites
    ? null
    : (visibleAgents.find((a) => a.id === focusedTab) ??
        visibleAgents.find((a) => a.id === activeAgentId) ??
        visibleAgents[0] ??
        null);

  const activeAgent =
    visibleAgents.find((a) => a.id === activeAgentId) ??
    agents.find((a) => a.id === activeAgentId) ??
    null;

  const optionsFor = (agentId: string): ConfigOption[] => {
    if (agentId === activeAgentId && activeOptions && activeOptions.length > 0) {
      return activeOptions;
    }
    return cache[agentOptionsCacheKey(agentId, cwd)]?.options ?? [];
  };

  const modelOptionFor = (agentId: string): ConfigOption | undefined => {
    if (agentId === activeAgentId && activeModelOption && activeModelOption.choices.length > 0) {
      return activeModelOption;
    }
    return optionsFor(agentId).find((o) => o.category === "model");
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
  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);

  const buildChoiceRow = (agent: AgentInfo, opt: ConfigOption, choice: ConfigChoice): SearchRow => {
    const label = cleanModelName(choice);
    const multiplier = extractMultiplier(choice.description, choice.name);
    const desc = choice.description && choice.description !== multiplier ? choice.description : null;
    return {
      key: `${agent.id}::${choice.value}`,
      agent,
      modelOptionId: opt.id,
      choice,
      displayName: label,
      subtitle: choice.value !== label ? choice.value : desc,
      multiplier,
    };
  };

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
            const hay = `${agent.name} ${agent.id} ${label} ${choice.value} ${choice.description ?? ""}`.toLowerCase();
            if (hay.includes(trimmedQuery)) {
              out.push(buildChoiceRow(agent, opt, choice));
            }
          }
        } else if (agentMatches) {
          out.push({
            key: `${agent.id}::default`,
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

    if (showingFavorites) {
      const out: SearchRow[] = [];
      for (const key of favorites) {
        const sep = key.indexOf("::");
        if (sep <= 0) continue;
        const agentId = key.slice(0, sep);
        const value = key.slice(sep + 2);
        const agent = visibleAgents.find((a) => a.id === agentId);
        if (!agent) continue;
        const opt = modelOptionFor(agent.id);
        const choice = opt?.choices.find((c) => c.value === value);
        if (opt && choice) {
          out.push(buildChoiceRow(agent, opt, choice));
        }
      }
      return out;
    }

    if (!focusedAgent) return [];
    const opt = focusedModelOption;
    if (opt && opt.choices.length > 0) {
      return opt.choices.map((choice) => buildChoiceRow(focusedAgent, opt, choice));
    }
    return [
      {
        key: `${focusedAgent.id}::default`,
        agent: focusedAgent,
        choice: null,
        displayName: focusedAgent.name,
        subtitle: t("agentModelPicker.defaultModel"),
        multiplier: null,
      },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching, trimmedQuery, showingFavorites, favorites, visibleAgents, focusedAgent, focusedModelOption, cache, activeAgentId, activeOptions, activeModelOption, t]);

  useEffect(() => {
    if (!open) return;
    const selectedIdx = rows.findIndex(
      (r) =>
        r.agent.id === activeAgentId &&
        (r.choice ? r.choice.value === (activeModelValue ?? activeModelOption?.currentValue) : !activeModelValue),
    );
    setHighlightIndex(selectedIdx >= 0 ? selectedIdx : 0);
    scrollToHighlightRef.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, focusedTab, trimmedQuery]);

  useEffect(() => {
    if (!open || !scrollToHighlightRef.current) return;
    scrollToHighlightRef.current = false;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-row-index="${highlightIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [open, highlightIndex]);

  const currentModelValue = activeModelValue ?? activeModelOption?.currentValue;
  const selectedRowIndex = useMemo(
    () =>
      rows.findIndex(
        (r) =>
          r.agent.id === activeAgentId &&
          (r.choice ? r.choice.value === currentModelValue : !activeModelValue),
      ),
    [rows, activeAgentId, activeModelValue, currentModelValue],
  );
  const selectedRow = selectedRowIndex >= 0 ? rows[selectedRowIndex]! : null;
  const highlightedRow = rows[highlightIndex] ?? null;
  const targetRow = selectedRow ?? highlightedRow ?? rows[0] ?? null;
  const targetAgentId = targetRow?.agent.id ?? focusedAgent?.id ?? activeAgentId;
  const targetAgent = targetAgentId ? (visibleAgents.find((a) => a.id === targetAgentId) ?? null) : null;
  const targetCache = targetAgentId ? cache[agentOptionsCacheKey(targetAgentId, cwd)] : undefined;
  const targetOptions = targetAgentId ? optionsFor(targetAgentId) : [];
  const thoughtOption = targetOptions.find((o) => o.category === "thought_level" && o.choices.length > 0);
  const modeOptions = targetOptions.filter((o) => o.category === "mode" && o.choices.length > 0);
  const otherOptions = targetOptions.filter((o) => o.category === "other" && o.choices.length > 0);
  const isTargetCurrentAgent = targetAgentId === activeAgentId;
  const showsActiveOptionsLoading = isTargetCurrentAgent && !!activeOptionsLoading;
  const activeOptionsErrorText = isTargetCurrentAgent ? activeOptionsError : null;
  const showsActiveOptionsError = !showsActiveOptionsLoading && !!activeOptionsErrorText;
  const isTargetCurrentModel =
    !!targetRow &&
    isTargetCurrentAgent &&
    (targetRow.choice ? targetRow.choice.value === currentModelValue : !activeModelValue);
  const targetCanPrepare =
    !!targetAgent &&
    targetAgent.installed &&
    !targetAgent.error &&
    targetAgent.auth.state !== "required";

  const pickRow = (row: SearchRow, optionChanges?: Record<string, string>) => {
    onSelect({
      agentId: row.agent.id,
      modelOptionId: row.modelOptionId,
      modelValue: row.choice?.value,
      modelLabel: row.choice ? row.displayName : undefined,
      ...(optionChanges ? { optionChanges } : {}),
    });
  };

  const applyOptionChange = (option: ConfigOption, value: string) => {
    if (targetRow) {
      pickRow(targetRow, { [option.id]: value });
    } else if (targetAgentId) {
      onSelect({ agentId: targetAgentId, optionChanges: { [option.id]: value } });
    }
  };

  const toggleFavorite = (key: string) => {
    setFavorites((current) => {
      const next = current.includes(key)
        ? current.filter((item) => item !== key)
        : [key, ...current].slice(0, MAX_FAVORITES);
      writeFavorites(next);
      return next;
    });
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

  const rightHeaderLabel = thoughtOption
    ? optionText(t, thoughtOption.name)
    : otherOptions.length > 0
      ? t("composer.moreOptions")
      : t("option.thinkingLevel");
  const rightHeaderModel = targetRow ? shortModelName(targetRow.displayName) : "";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={disabled || visibleAgents.length === 0}
        aria-label={t("option.model")}
        data-agent-model-picker-trigger
        title={activeAgent ? `${activeAgent.name} · ${triggerLabel}` : triggerLabel}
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
        className="w-[min(37rem,calc(100vw-1.5rem))] overflow-hidden p-0"
      >
        <div className="flex h-72 min-h-0">
          <div
            role="tablist"
            aria-label={t("settings.agents")}
            data-agent-model-agents
            className="flex w-11 shrink-0 flex-col items-center border-e border-border/60 bg-muted/25 py-1.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={!searching && showingFavorites}
              aria-label={t("modelPicker.favorites")}
              title={t("modelPicker.favorites")}
              data-agent-tab={FAVORITES_TAB}
              onClick={() => {
                setQuery("");
                setFocusedTab(FAVORITES_TAB);
                setHighlightIndex(0);
              }}
              className={cn(
                "relative flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors",
                !searching && showingFavorites
                  ? "bg-accent/70 text-foreground"
                  : "text-muted-foreground hover:bg-accent/55 hover:text-foreground",
              )}
            >
              <StarIcon className={cn("size-4", !searching && showingFavorites && "fill-current")} />
              {!searching && showingFavorites ? (
                <span className="absolute end-0 top-1.5 bottom-1.5 w-0.5 rounded-full bg-primary" aria-hidden />
              ) : null}
            </button>

            <div className="my-1.5 h-px w-5 shrink-0 bg-border/60" aria-hidden />

            <div className="flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto px-1">
              {visibleAgents.map((agent) => {
                const isFocused = !searching && focusedAgent?.id === agent.id;
                const isCurrent = agent.id === activeAgentId;
                return (
                  <button
                    key={agent.id}
                    type="button"
                    role="tab"
                    aria-selected={isFocused}
                    aria-label={agent.name}
                    title={agent.name}
                    data-agent-tab={agent.id}
                    onClick={() => {
                      setQuery("");
                      setFocusedTab(agent.id);
                      setHighlightIndex(0);
                      void loadAgentOptions(agent.id, cwd, { revision: optionsRevision[agent.id] ?? 0 });
                    }}
                    className={cn(
                      "relative flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors",
                      isFocused
                        ? "bg-accent/70 text-foreground"
                        : isCurrent
                          ? "bg-accent/35 text-foreground"
                          : "text-muted-foreground hover:bg-accent/55 hover:text-foreground",
                    )}
                  >
                    <AgentIcon agentId={agent.id} className="size-4.5 shrink-0" />
                    {isFocused ? (
                      <span className="absolute end-0 top-1.5 bottom-1.5 w-0.5 rounded-full bg-primary" aria-hidden />
                    ) : isCurrent ? (
                      <span className="absolute end-0.5 bottom-0.5 size-1.5 rounded-full bg-primary" aria-hidden />
                    ) : null}
                  </button>
                );
              })}
            </div>

            <div className="mt-1.5 h-px w-5 shrink-0 bg-border/60" aria-hidden />

            <button
              type="button"
              aria-label={t("settings.agents")}
              title={t("settings.agents")}
              onClick={() => {
                setOpen(false);
                actions.navigate({ view: "settings", section: "agents" });
              }}
              className="mt-1 flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/55 hover:text-foreground"
            >
              <PlusIcon className="size-4" />
            </button>
          </div>

          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3">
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
                    scrollToHighlightRef.current = true;
                    setHighlightIndex((i) => Math.min(Math.max(0, rows.length - 1), i + 1));
                  } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    scrollToHighlightRef.current = true;
                    setHighlightIndex((i) => Math.max(0, i - 1));
                  } else if (event.key === "Enter" && rows[highlightIndex]) {
                    event.preventDefault();
                    pickRow(rows[highlightIndex]!);
                  }
                }}
                placeholder={`${t("modelPicker.search")}…`}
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
                  className="cursor-pointer text-xs text-muted-foreground hover:text-foreground"
                >
                  ×
                </button>
              ) : !searching && focusedAgent ? (
                focusedCache?.loading ? (
                  <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
                ) : focusedCanPrepare ? (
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
                    className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <RefreshCwIcon className="size-3.5" />
                  </button>
                ) : null
              ) : null}
            </div>

            <div
              ref={listRef}
              id={listboxId}
              role="listbox"
              aria-label={showingFavorites ? t("modelPicker.favorites") : (focusedAgent?.name ?? t("modelPicker.search"))}
              data-agent-model-list
              onMouseLeave={() => {
                if (selectedRowIndex >= 0) setHighlightIndex(selectedRowIndex);
              }}
              className="min-w-0 flex-1 overflow-y-auto p-1.5"
            >
              {rows.length === 0 ? (
                <div className="px-2.5 py-2 text-xs text-muted-foreground">
                  {showingFavorites && !searching ? t("modelPicker.favoritesEmpty") : t("palette.empty")}
                </div>
              ) : (
                rows.map((row, index) => {
                  const isSelected =
                    row.agent.id === activeAgentId &&
                    (row.choice ? row.choice.value === currentModelValue : !activeModelValue);
                  const canStar = !!row.choice;
                  const starred = canStar && favoriteSet.has(row.key);
                  return (
                    <div
                      key={row.key}
                      id={`${listboxId}-opt-${index}`}
                      role="option"
                      aria-selected={index === highlightIndex}
                      data-current={isSelected ? "true" : undefined}
                      data-row-index={index}
                      data-model-row={row.choice?.value ?? "default"}
                      data-row-agent={row.agent.id}
                      title={row.subtitle ? `${row.displayName} — ${row.subtitle}` : row.displayName}
                      onMouseMove={() => setHighlightIndex(index)}
                      onClick={() => pickRow(row)}
                      className={cn(
                        "group flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors",
                        isSelected
                          ? index === highlightIndex
                            ? "bg-primary/16 font-medium ring-1 ring-inset ring-primary/30"
                            : "bg-primary/12 font-medium ring-1 ring-inset ring-primary/25"
                          : index === highlightIndex && "bg-accent",
                      )}
                    >
                      <AgentIcon agentId={row.agent.id} className="size-4 shrink-0" />
                      <span className="min-w-0 flex-1 truncate text-foreground">{row.displayName}</span>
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
                      {canStar ? (
                        <button
                          type="button"
                          aria-label={t("modelPicker.favorites")}
                          aria-pressed={starred}
                          onClick={(event) => {
                            event.stopPropagation();
                            toggleFavorite(row.key);
                          }}
                          className={cn(
                            "flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm transition-opacity hover:bg-background/60",
                            starred
                              ? "text-warning-foreground opacity-100"
                              : "text-muted-foreground opacity-0 group-hover:opacity-100 focus:opacity-100",
                          )}
                        >
                          <StarIcon className={cn("size-3", starred && "fill-current")} />
                        </button>
                      ) : null}
                    </div>
                  );
                })
              )}
              {!searching && !showingFavorites && focusedAgent && focusedCache?.needsSession && focusedCanPrepare && !focusedModelOption?.choices.length ? (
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

          <div
            data-agent-model-thinking
            className="flex w-36 shrink-0 flex-col overflow-hidden border-s border-border/60 sm:w-44"
          >
            <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
              <span className="truncate text-xs font-medium text-muted-foreground">
                {rightHeaderLabel}
              </span>
              {rightHeaderModel ? (
                <span className="max-w-20 shrink-0 truncate text-xs text-muted-foreground/80">
                  {rightHeaderModel}
                </span>
              ) : null}
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
              {showsActiveOptionsLoading || (!thoughtOption && !showsActiveOptionsError && targetCache?.loading) ? (
                <div className="flex min-h-9 items-center gap-2 px-2.5 text-xs text-muted-foreground">
                  <Spinner className="size-3.5" />
                  <span>{t("common.loading")}</span>
                </div>
              ) : showsActiveOptionsError ? (
                <div className="flex min-h-9 flex-col items-start gap-1.5 px-2.5 py-1.5 text-xs text-muted-foreground">
                  <span className="break-words">{activeOptionsErrorText}</span>
                  {onRetryActiveOptions ? (
                    <button
                      type="button"
                      onClick={onRetryActiveOptions}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border/70 px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <RefreshCwIcon className="size-3" />
                      {t("composer.loadOptions")}
                    </button>
                  ) : null}
                </div>
              ) : thoughtOption ? (
                thoughtOption.choices.map((choice) => {
                  const selected = isTargetCurrentModel && thoughtOption.currentValue === choice.value;
                  return (
                    <button
                      key={choice.value}
                      type="button"
                      data-thinking-choice={choice.value}
                      aria-pressed={selected}
                      onClick={() => applyOptionChange(thoughtOption, choice.value)}
                      className={cn(
                        "flex min-h-9 w-full shrink-0 cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors",
                        selected
                          ? "bg-primary/12 font-medium text-foreground ring-1 ring-inset ring-primary/30"
                          : "text-foreground/90 hover:bg-accent",
                      )}
                    >
                      <span className="truncate">{optionText(t, readable(choice))}</span>
                    </button>
                  );
                })
              ) : (
                <div className="flex min-h-9 items-center px-2.5 text-xs text-muted-foreground">
                  {t("modelPicker.noEffort")}
                </div>
              )}

              {otherOptions.length > 0 ? (
                <div className={cn("flex flex-col gap-0.5", "mt-1 border-t border-border/60 pt-1")}>
                  {otherOptions.map((option) => (
                    <OptionMenuRow
                      key={option.id}
                      option={option}
                      value={option.currentValue}
                      onChange={(value) => applyOptionChange(option, value)}
                    />
                  ))}
                </div>
              ) : null}

              {targetAgent && targetCache?.needsSession && targetCanPrepare && !thoughtOption && otherOptions.length === 0 ? (
                <button
                  type="button"
                  onClick={() =>
                    void loadAgentOptions(targetAgent.id, cwd, {
                      prepare: true,
                      force: true,
                      revision: optionsRevision[targetAgent.id] ?? 0,
                    })
                  }
                  className="mx-1 mt-1 inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md border border-border/70 px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <RefreshCwIcon className="size-3" />
                  {t("composer.loadOptions")}
                </button>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex min-h-10 flex-wrap items-center gap-1.5 border-t border-border/60 bg-muted/35 px-3 py-1.5">
          <div className="ms-auto flex flex-wrap items-center justify-end gap-1">
            {modeOptions.map((option) => (
              <FooterModeMenu
                key={option.id}
                option={option}
                value={option.currentValue}
                onChange={(value) => applyOptionChange(option, value)}
              />
            ))}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
