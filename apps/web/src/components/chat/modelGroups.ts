import type { ConfigOption } from "~/api/types";

type RawChoice = ConfigOption["choices"][number];

export interface ModelChoice extends RawChoice {
  /** Model name without the provider / routing group suffix. */
  label: string;
  /** Provider or routing group ("routing group", "ClinePass", ...), empty when the agent gave none. */
  section: string;
  /** Shown after the label when two models of one group share a display name. */
  hint?: string;
}

export interface ModelGroup {
  section: string;
  choices: ModelChoice[];
}

const SEPARATOR = " · ";

/** Splits "DeepSeek V4.1 Flash 1017 · routing group" into name and group. Names may contain "·"
 * themselves ("书生·端砚"), so only the spaced separator counts. */
export function splitModelName(name: string): { label: string; section: string } {
  const index = name.lastIndexOf(SEPARATOR);
  if (index <= 0) return { label: name.trim(), section: "" };
  const section = name.slice(index + SEPARATOR.length).trim();
  const label = name.slice(0, index).trim();
  if (!section || !label) return { label: name.trim(), section: "" };
  return { label, section };
}

const key = (section: string, text: string) => `${section}\u0000${text}`;

/** True when the list is a multi-provider catalog worth showing Paseo-style (grouped by provider). */
export function isGroupedModelList(option: Pick<ConfigOption, "category" | "choices">) {
  if (option.category !== "model") return false;
  const sections = new Set<string>();
  for (const choice of option.choices) {
    const section = choice.group?.trim() || splitModelName(choice.name).section;
    if (section) sections.add(section);
  }
  return sections.size >= 2;
}

/**
 * Groups a model catalog by provider / routing group, keeping the agent's order (so the primary
 * routing group stays first). A choice listed twice with the same id is kept once. Claude also lists
 * aliases (opus / sonnet / haiku) named after another entry's id; they take that model's name and
 * group, and disappear when that model is listed itself. Different models that share a display name
 * inside one group get their id as a hint so both stay selectable.
 */
export function groupModels(option: Pick<ConfigOption, "choices">): { choices: ModelChoice[]; groups: ModelGroup[] } {
  const byValue = new Map(option.choices.map((choice) => [choice.value, choice] as const));
  const described = option.choices.map((choice) => {
    const own = splitModelName(choice.name);
    const ownSection = choice.group?.trim() || own.section;
    const target = !ownSection ? byValue.get(choice.name.trim()) : undefined;
    if (target && target !== choice) {
      const split = splitModelName(target.name);
      return { choice, label: split.label, section: target.group?.trim() || split.section, aliasOf: target.value };
    }
    return { choice, label: ownSection && own.section ? own.label : choice.name.trim(), section: ownSection, aliasOf: null as string | null };
  });
  const realIds = new Set(described.filter((entry) => !entry.aliasOf).map((entry) => key(entry.section, entry.choice.value)));
  const seenValues = new Set<string>();
  const choices: ModelChoice[] = [];
  for (const entry of described) {
    if (seenValues.has(entry.choice.value)) continue;
    if (entry.aliasOf && realIds.has(key(entry.section, entry.aliasOf))) continue;
    seenValues.add(entry.choice.value);
    choices.push({ ...entry.choice, label: entry.label, section: entry.section });
  }
  const byName = new Map<string, ModelChoice[]>();
  for (const choice of choices) {
    const nameKey = key(choice.section, choice.label.toLowerCase());
    byName.set(nameKey, [...(byName.get(nameKey) ?? []), choice]);
  }
  for (const list of byName.values()) {
    if (list.length < 2) continue;
    for (const choice of list) choice.hint = choice.value.replace(/\[1m\]$/i, "");
  }
  const groups: ModelGroup[] = [];
  const index = new Map<string, ModelGroup>();
  for (const choice of choices) {
    let group = index.get(choice.section);
    if (!group) {
      group = { section: choice.section, choices: [] };
      index.set(choice.section, group);
      groups.push(group);
    }
    group.choices.push(choice);
  }
  return { choices, groups };
}

export function matchesQuery(choice: ModelChoice, query: string) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = `${choice.label} ${choice.section} ${choice.value} ${choice.description ?? ""}`.toLowerCase();
  return terms.every((term) => haystack.includes(term));
}
