import type { ConfigOption } from "~/api/types";
import type { Translate } from "~/i18n";
import { en, type MessageKey } from "~/i18n/en";

export type Choice = ConfigOption["choices"][number] & { label: string; section: string; multiplier?: string | null };

const MULTIPLIER_RE = /(?:^|[\s(·])(?:x\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*x)(?:$|[\s)·,]|credits?\b)/i;

/** Extracts a credit multiplier such as `0.29x`, `x0.53`, `1x`, or `x0.00 credits` from agent text. */
export function extractMultiplier(...texts: (string | null | undefined)[]): string | null {
  for (const text of texts) {
    if (!text) continue;
    const match = MULTIPLIER_RE.exec(text);
    const raw = match?.[1] ?? match?.[2];
    if (!raw) continue;
    const num = Number.parseFloat(raw);
    if (!Number.isFinite(num) || num < 0) continue;
    return num === 0 ? "0x" : `${Number(num.toFixed(4))}x`;
  }
  return null;
}

const DANGER_TERMS = [
  "bypass",
  "yolo",
  "danger",
  "full-access",
  "full_access",
  "full access",
  "unrestricted",
  "autonomous",
  "dontask",
  "dont-ask",
  "skip-permissions",
  "skip_permissions",
  "trust-all",
  "allow-all",
  "auto-approve",
  "auto_approve",
  "turbo",
];

/** Mirrors the core's danger rules so a mode that relaxes safeguards is flagged even when an
 * agent (or an older core) did not mark it. */
export function isDangerChoice(option: Pick<ConfigOption, "id" | "name" | "category">, choice: ConfigOption["choices"][number]) {
  if (choice.danger) return true;
  const key = `${option.id} ${option.name}`.toLowerCase();
  const governs = option.category === "mode" || /mode|perm|approval|sandbox|autopilot|trust|safety|policy/.test(key);
  if (!governs) return false;
  const texts = [choice.value, choice.name].map((text) => text.trim().toLowerCase());
  if (key.includes("approval") && texts[0] === "never") return true;
  if (key.includes("autopilot") && texts.some((text) => ["on", "true", "enabled", "always"].includes(text))) return true;
  return texts.some((text) => DANGER_TERMS.some((term) => text.includes(term)));
}

/** Some agents report a choice only by its id ("acceptEdits", "xhigh"). Show that id as words; the value is untouched. */
export function readable(choice: Pick<ConfigOption["choices"][number], "name" | "value">): string {
  if (choice.name !== choice.value || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(choice.name)) return choice.name;
  const words = choice.name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const plain = (text: string) => text.toLowerCase().replace(/['’]/g, "").replace(/[-_\s]+/g, " ");

const KNOWN = new Map(
  (Object.keys(en) as MessageKey[]).filter((key) => key.startsWith("option.")).map((key) => [plain(en[key]), key]),
);

/** Settings arrive named in English, whichever agent they come from. Common wording is shown in the
 * user's language and everything else as the agent wrote it. */
export function optionText(t: Translate, text: string): string {
  const key = KNOWN.get(plain(text));
  const translated = key ? t(key) : text;
  return translated.toLowerCase() === text.toLowerCase() ? text : translated;
}

/** Agents report choices with their own labels. A shared " · Provider" suffix becomes a group. */
export function prepare(option: ConfigOption, t: Translate): Choice[] {
  const suffixed = option.choices.length > 1 && option.choices.every((choice) => / · [^·]+$/.test(choice.name));
  const text = (value: string) => (option.category === "model" ? value : optionText(t, value));
  return option.choices.map((choice) => {
    const multiplier = option.category === "model" ? extractMultiplier(choice.description, choice.name) : null;
    const known = { ...choice, danger: isDangerChoice(option, choice), description: choice.description && text(choice.description), multiplier };
    if (choice.group || !suffixed) return { ...known, label: text(readable(choice)), section: choice.group ?? "" };
    const index = choice.name.lastIndexOf(" · ");
    return { ...known, label: text(choice.name.slice(0, index)), section: choice.name.slice(index + 3) };
  });
}

/** The name of a value an agent recorded, which its current choices may no longer list. */
export function recordedLabel(option: ConfigOption | undefined, value: string, t: Translate): string {
  const known = option && prepare(option, t).find((choice) => choice.value === value)?.label;
  if (known) return known;
  const id = /^claude-(.+?)(?:-\d{8})?$/.exec(value)?.[1];
  if (!id) return /^[a-z]+$/i.test(value) ? optionText(t, readable({ name: value, value })) : value;
  return id.replace(/(\d)-(?=\d)/g, "$1.").split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

const LEGACY_MODEL_RE = /\b(deprecated|legacy|superseded|older generation|end[- ]of[- ]life|eol)\b/i;

/** Detects whether an agent explicitly marks a model choice as legacy/deprecated. */
export function isLegacyModel(...texts: (string | null | undefined)[]): boolean {
  return texts.some((text) => Boolean(text && LEGACY_MODEL_RE.test(text)));
}

/** Finds an agent's own selectable context-window option (for example CodeBuddy's `context_window`). */
export function findNativeContextOption(options: ConfigOption[]): ConfigOption | undefined {
  return options.find(
    (o) =>
      o.category !== "model" &&
      o.choices.length > 0 &&
      (o.id.toLowerCase().includes("context") || o.name.toLowerCase().includes("context")),
  );
}
