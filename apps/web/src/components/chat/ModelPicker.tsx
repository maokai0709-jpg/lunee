import { ChevronDownIcon, SearchIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ConfigOption } from "~/api/types";
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/overlay";
import { composerControlClass } from "./OptionPicker";
import { groupModels, matchesQuery, type ModelChoice } from "./modelGroups";
import { extractMultiplier, isLegacyModel } from "./optionChoices";

/**
 * Paseo-style model browser for catalogs that span several providers / routing groups: a search box
 * on top, the providers in a left rail and the chosen provider's models on the right. Typing searches
 * every provider at once and shows each hit's provider. Works the same in a new chat and inside an
 * existing conversation; picking a model applies it to the next turn.
 */
export function ModelPicker({
  option,
  onChange,
  disabled,
  iconOnly,
}: {
  option: ConfigOption;
  onChange: (value: string) => void;
  disabled?: boolean;
  iconOnly?: boolean;
}) {
  const t = useT();
  const { choices, groups } = useMemo(() => groupModels(option), [option]);
  const current = choices.find((choice) => choice.value === option.currentValue);
  const label = current ? current.label : option.currentValue || option.name;
  const tooltip = current?.section ? `${option.name}: ${current.label} · ${current.section}` : `${option.name}: ${label}`;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [section, setSection] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  const searching = query.trim().length > 0;
  const visible: ModelChoice[] = searching
    ? choices.filter((choice) => matchesQuery(choice, query))
    : (groups.find((group) => group.section === section) ?? groups[0])?.choices ?? [];

  const pick = (choice: ModelChoice | undefined) => {
    if (!choice) return;
    if (choice.value !== option.currentValue) onChange(choice.value);
    setOpen(false);
  };

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const triggerClass = cn(
    composerControlClass,
    iconOnly ? "px-1.5" : "min-w-0 shrink min-w-[5.5rem] max-w-full",
  );
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setQuery("");
          const selected = choices.find((choice) => choice.value === option.currentValue);
          const startSection = selected?.section ?? groups[0]?.section ?? "";
          setSection(startSection);
          const list = groups.find((group) => group.section === startSection)?.choices ?? [];
          setActive(Math.max(0, list.findIndex((choice) => choice.value === option.currentValue)));
        }
      }}
    >
      <PopoverTrigger disabled={disabled} className={triggerClass} aria-label={option.name} title={tooltip} data-model-picker>
        {iconOnly ? null : (
          <span className={cn("min-w-0 truncate", !current && !option.currentValue && "text-muted-foreground")}>{label}</span>
        )}
        <ChevronDownIcon className="-me-1 size-3 shrink-0 opacity-70" />
      </PopoverTrigger>
      <PopoverPopup side="top" align="start" className="w-[26rem] max-w-[calc(100vw-1rem)] p-0" initialFocus={inputRef}>
        <div className="flex items-center gap-2 border-b px-3">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            placeholder={`${t("modelPicker.search")}…`}
            aria-label={t("modelPicker.search")}
            aria-controls={listboxId}
            aria-expanded={open}
            aria-activedescendant={visible[active] ? `${listboxId}-opt-${active}` : undefined}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const delta = event.key === "ArrowDown" ? 1 : -1;
                setActive((value) => (value + delta + visible.length) % Math.max(1, visible.length));
              } else if (event.key === "Enter") {
                event.preventDefault();
                pick(visible[active]);
              }
            }}
            className="h-9 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-placeholder"
          />
        </div>
        <div className="flex h-[min(20rem,var(--available-height))]">
          {!searching ? (
            <div role="tablist" aria-label={t("modelPicker.providers")} className="w-36 shrink-0 overflow-y-auto border-e p-1">
              {groups.map((group) => {
                const selected = group.section === (groups.find((entry) => entry.section === section) ?? groups[0])?.section;
                const holdsCurrent = group.choices.some((choice) => choice.value === option.currentValue);
                return (
                  <button
                    key={group.section || "-"}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => {
                      setSection(group.section);
                      setActive(Math.max(0, group.choices.findIndex((choice) => choice.value === option.currentValue)));
                    }}
                    className={cn(
                      "flex min-h-7 w-full items-center gap-1.5 rounded-sm px-2 py-1 text-left text-sm",
                      selected ? "bg-accent font-medium" : "hover:bg-accent/60",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{group.section || t("modelPicker.other")}</span>
                    {holdsCurrent ? <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden /> : null}
                    <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">{group.choices.length}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
          <div ref={listRef} id={listboxId} role="listbox" aria-label={option.name} className="min-w-0 flex-1 overflow-y-auto p-1">
            {visible.length === 0 ? <div className="px-2 py-1.5 text-sm text-muted-foreground">{t("palette.empty")}</div> : null}
            {visible.map((choice, index) => {
              const selected = choice.value === option.currentValue;
              return (
                <button
                  key={choice.value}
                  id={`${listboxId}-opt-${index}`}
                  type="button"
                  role="option"
                  aria-selected={index === active}
                  data-current={selected ? "true" : undefined}
                  data-index={index}
                  title={choice.description ? `${choice.value} — ${choice.description}` : choice.value}
                  onMouseMove={() => setActive(index)}
                  onClick={() => pick(choice)}
                  className={cn(
                    "flex min-h-7 w-full items-center gap-2 rounded-sm px-2 py-1 text-left text-sm transition-colors",
                    selected
                      ? index === active
                        ? "bg-primary/16 font-medium ring-1 ring-inset ring-primary/30"
                        : "bg-primary/12 font-medium ring-1 ring-inset ring-primary/25"
                      : index === active && "bg-accent",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {choice.label}
                    {choice.hint ? <span className="ms-1.5 font-mono text-2xs text-muted-foreground">{choice.hint}</span> : null}
                  </span>
                  {isLegacyModel(choice.description, choice.label) ? (
                    <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
                      {t("modelPicker.legacy")}
                    </span>
                  ) : null}
                  {(() => {
                    const multiplier = extractMultiplier(choice.description, choice.label);
                    return multiplier ? (
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">{multiplier}</span>
                    ) : null;
                  })()}
                  {searching && choice.section ? (
                    <span className="max-w-28 shrink-0 truncate text-xs text-muted-foreground">{choice.section}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
