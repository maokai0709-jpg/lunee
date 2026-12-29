// ThemeFile v1 import format adapted from MIT open-source theme conventions; see THIRD_PARTY_NOTICES.md.
import auroraWallpaper from "~/assets/wallpapers/aurora.webp";
import fjordWallpaper from "~/assets/wallpapers/fjord.webp";
import sunsetWallpaper from "~/assets/wallpapers/sunset.webp";

export type ThemeMode = "light" | "dark";
export type ThemeAppearance = ThemeMode | "both";
export type ThemeCategory = "paper" | "vivid" | "wallpaper";

export interface ThemePaletteTokens {
  bgHex: string;
  background: string;
  sidebar: string;
  card: string;
  surfaceRaised: string;
  popover: string;
  foreground: string;
  mutedForeground: string;
  primary: string;
  primaryForeground: string;
  secondary: string;
  secondaryForeground: string;
  muted: string;
  accent: string;
  accentForeground: string;
  border: string;
  input: string;
  ring: string;
  messageSurface: string;
  messageForeground: string;
  messageAction: string;
  messageActionForeground: string;
  messageActionHover: string;
  codeBackground: string;
  sidebarForeground: string;
  sidebarMutedForeground: string;
  sidebarRowHover: string;
  sidebarRowActive: string;
  sidebarBorder: string;
  scrollbarThumb: string;
  scrollbarThumbHover: string;
  error?: string;
  errorForeground?: string;
  errorSurface?: string;
  warning?: string;
  warningForeground?: string;
  warningSurface?: string;
  info?: string;
  infoForeground?: string;
  success?: string;
  successForeground?: string;
  diffAddition?: string;
  diffDeletion?: string;
  diffAdditionForeground?: string;
  diffDeletionForeground?: string;
}

export type ThemeColorRole = Exclude<keyof ThemePaletteTokens, "bgHex">;
export type ThemeSwatch = [background: string, sidebar: string, accent: string, text: string];

export interface BuiltInTheme {
  id: string;
  nameKey: BuiltInThemeNameKey;
  category: ThemeCategory;
  wallpaper?: string;
  swatch: Record<ThemeMode, ThemeSwatch>;
  light: ThemePaletteTokens;
  dark: ThemePaletteTokens;
}

export interface CustomThemeSeed {
  background: string;
  sidebar: string;
  primary: string;
  foreground: string;
  card: string;
  messageSurface: string;
}

export interface CustomTheme {
  id: string;
  name: string;
  appearance: ThemeAppearance;
  light?: CustomThemeSeed;
  dark?: CustomThemeSeed;
  overrides?: Partial<Record<ThemeMode, Partial<ThemePaletteTokens>>>;
}

export type BuiltInThemeNameKey =
  | "theme.name.paper"
  | "theme.name.parchment"
  | "theme.name.solarized"
  | "theme.name.rosePine"
  | "theme.name.sakura"
  | "theme.name.matcha"
  | "theme.name.cobalt"
  | "theme.name.amber"
  | "theme.name.sunsetGlass"
  | "theme.name.fjordMist"
  | "theme.name.auroraGlass";

export const SEED_ROLES = ["background", "sidebar", "primary", "foreground", "card", "messageSurface"] as const satisfies readonly (keyof CustomThemeSeed)[];
export type SeedRole = (typeof SEED_ROLES)[number];

/** Roles derived from each seed colour. Editing a seed drops imported overrides for these roles,
 * so the change shows instead of being masked by colours tuned for the old seed. */
export const SEED_DEPENDENTS: Record<SeedRole, ThemeColorRole[]> = {
  background: ["secondary", "muted", "accent", "border", "input", "codeBackground", "scrollbarThumb", "scrollbarThumbHover", "messageActionHover"],
  sidebar: ["sidebarRowHover", "sidebarRowActive", "sidebarBorder"],
  primary: ["primaryForeground", "ring", "messageAction", "messageActionForeground", "messageActionHover"],
  foreground: [
    "mutedForeground",
    "secondaryForeground",
    "accentForeground",
    "messageForeground",
    "sidebarForeground",
    "sidebarMutedForeground",
    "border",
    "input",
    "secondary",
    "muted",
    "accent",
    "scrollbarThumb",
    "scrollbarThumbHover",
  ],
  card: ["surfaceRaised", "popover", "codeBackground"],
  messageSurface: [],
};

/** Every palette role and the custom property it drives. */
export const TOKEN_VARS: Record<ThemeColorRole, string[]> = {
  background: ["--background"],
  sidebar: ["--sidebar"],
  card: ["--card"],
  surfaceRaised: ["--surface-raised"],
  popover: ["--popover"],
  foreground: ["--foreground", "--card-foreground", "--popover-foreground"],
  mutedForeground: ["--muted-foreground", "--placeholder", "--secondary-label", "--icon-muted"],
  primary: ["--primary"],
  primaryForeground: ["--primary-foreground"],
  secondary: ["--secondary"],
  secondaryForeground: ["--secondary-foreground"],
  muted: ["--muted"],
  accent: ["--accent"],
  accentForeground: ["--accent-foreground"],
  border: ["--border"],
  input: ["--input"],
  ring: ["--ring"],
  messageSurface: ["--message-surface"],
  messageForeground: ["--message-foreground"],
  messageAction: ["--message-action"],
  messageActionForeground: ["--message-action-foreground"],
  messageActionHover: ["--message-action-hover"],
  codeBackground: ["--code-background"],
  sidebarForeground: ["--sidebar-foreground"],
  sidebarMutedForeground: ["--sidebar-muted-foreground"],
  sidebarRowHover: ["--sidebar-row-hover"],
  sidebarRowActive: ["--sidebar-row-active"],
  sidebarBorder: ["--sidebar-border"],
  scrollbarThumb: ["--app-scrollbar-thumb"],
  scrollbarThumbHover: ["--app-scrollbar-thumb-hover"],
  error: ["--error", "--destructive"],
  errorForeground: ["--error-foreground", "--destructive-foreground"],
  errorSurface: ["--error-surface"],
  warning: ["--warning"],
  warningForeground: ["--warning-foreground"],
  warningSurface: ["--warning-surface"],
  info: ["--info"],
  infoForeground: ["--info-foreground"],
  success: ["--success"],
  successForeground: ["--success-foreground"],
  diffAddition: ["--diff-addition"],
  diffDeletion: ["--diff-deletion"],
  diffAdditionForeground: ["--diff-addition-foreground"],
  diffDeletionForeground: ["--diff-deletion-foreground"],
};

export const COLOR_ROLES = Object.keys(TOKEN_VARS) as ThemeColorRole[];
export const MANAGED_VARS = [...new Set(Object.values(TOKEN_VARS).flat())];

const mix = (a: string, share: number, b: string) => `color-mix(in srgb, ${a} ${share}%, ${b})`;

function hexChannels(color: string): [number, number, number] | null {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return null;
  const value = Number.parseInt(match[1]!, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function luminance(color: string): number | null {
  const channels = hexChannels(color);
  if (!channels) return null;
  const [r, g, b] = channels.map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number | null {
  const la = luminance(a);
  const lb = luminance(b);
  if (la === null || lb === null) return null;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Picks the readable text colour for a filled accent. Only hex accents can be measured; other
 * colour syntaxes fall back to the usual choice for the mode. */
function onColor(fill: string, mode: ThemeMode, light: string, dark: string) {
  const l = luminance(fill);
  if (l === null) return mode === "dark" ? dark : light;
  return l > 0.36 ? dark : light;
}

type BaseTokens = Pick<ThemePaletteTokens, "background" | "foreground" | "primary"> & Partial<ThemePaletteTokens>;

/** Fills every role a palette leaves out with colours mixed from the ones it has. */
export function completeTokens(base: BaseTokens, mode: ThemeMode): ThemePaletteTokens {
  const dark = mode === "dark";
  const { background: bg, foreground: fg, primary } = base;
  const sidebar = base.sidebar ?? (dark ? mix(fg, 3, bg) : mix(fg, 2.5, bg));
  const card = base.card ?? (dark ? mix(fg, 4, bg) : mix("#ffffff", 60, bg));
  const surfaceRaised = base.surfaceRaised ?? card;
  const primaryForeground = base.primaryForeground ?? onColor(primary, mode, "#ffffff", hexChannels(bg) ? bg : "#111111");
  const mutedForeground = base.mutedForeground ?? mix(fg, dark ? 64 : 62, bg);
  return {
    ...base,
    bgHex: base.bgHex ?? (hexChannels(bg) ? bg.toLowerCase() : dark ? "#111111" : "#fafafa"),
    background: bg,
    sidebar,
    card,
    surfaceRaised,
    popover: base.popover ?? surfaceRaised,
    foreground: fg,
    mutedForeground,
    primary,
    primaryForeground,
    secondary: base.secondary ?? mix(fg, dark ? 6 : 5, bg),
    secondaryForeground: base.secondaryForeground ?? fg,
    muted: base.muted ?? mix(fg, dark ? 5 : 4, bg),
    accent: base.accent ?? mix(fg, dark ? 9 : 7, bg),
    accentForeground: base.accentForeground ?? fg,
    border: base.border ?? mix(fg, dark ? 13 : 12, bg),
    input: base.input ?? mix(fg, dark ? 19 : 18, bg),
    ring: base.ring ?? primary,
    messageSurface: base.messageSurface ?? mix(fg, dark ? 10 : 8, bg),
    messageForeground: base.messageForeground ?? fg,
    messageAction: base.messageAction ?? primary,
    messageActionForeground: base.messageActionForeground ?? primaryForeground,
    messageActionHover: base.messageActionHover ?? mix(primary, 90, bg),
    codeBackground: base.codeBackground ?? mix(card, 70, bg),
    sidebarForeground: base.sidebarForeground ?? fg,
    sidebarMutedForeground: base.sidebarMutedForeground ?? mutedForeground,
    sidebarRowHover: base.sidebarRowHover ?? mix(fg, dark ? 7 : 6, sidebar),
    sidebarRowActive: base.sidebarRowActive ?? (dark ? mix(fg, 11, sidebar) : mix("#ffffff", 70, sidebar)),
    sidebarBorder: base.sidebarBorder ?? base.border ?? mix(fg, dark ? 11 : 10, sidebar),
    scrollbarThumb: base.scrollbarThumb ?? mix(fg, dark ? 26 : 18, "transparent"),
    scrollbarThumbHover: base.scrollbarThumbHover ?? mix(fg, dark ? 38 : 30, "transparent"),
  };
}

export function deriveTokensFromSeed(seed: CustomThemeSeed, mode: ThemeMode, overrides?: Partial<ThemePaletteTokens>): ThemePaletteTokens {
  const derived = completeTokens(
    {
      background: seed.background,
      sidebar: seed.sidebar,
      primary: seed.primary,
      foreground: seed.foreground,
      card: seed.card,
      messageSurface: seed.messageSurface,
    },
    mode,
  );
  const merged: ThemePaletteTokens = { ...derived, ...overrides };
  merged.bgHex = resolveColorHex(merged.background) ?? derived.bgHex;
  return merged;
}

function builtIn(
  id: string,
  nameKey: BuiltInThemeNameKey,
  category: ThemeCategory,
  light: BaseTokens & { bgHex: string },
  dark: BaseTokens & { bgHex: string },
  wallpaper?: string,
): BuiltInTheme {
  const lightTokens = completeTokens(light, "light");
  const darkTokens = completeTokens(dark, "dark");
  const swatch = (tokens: ThemePaletteTokens): ThemeSwatch => [tokens.background, tokens.sidebar, tokens.primary, tokens.foreground];
  return { id, nameKey, category, wallpaper, swatch: { light: swatch(lightTokens), dark: swatch(darkTokens) }, light: lightTokens, dark: darkTokens };
}

export const BUILT_IN_THEMES: BuiltInTheme[] = [
  builtIn(
    "paper",
    "theme.name.paper",
    "paper",
    {
      bgHex: "#f5f7fc",
      background: "#f5f7fc",
      sidebar: "#eaeef9",
      card: "#ffffff",
      surfaceRaised: "#ffffff",
      popover: "#fdfeff",
      foreground: "#1a1e2a",
      mutedForeground: "#5b647a",
      primary: "#c74e22",
      primaryForeground: "#ffffff",
      secondary: "#e9edf7",
      secondaryForeground: "#1a1e2a",
      muted: "#edf1fa",
      accent: "#e2e8f7",
      accentForeground: "#1a1e2a",
      border: "#d3dcf0",
      input: "#c5d0e8",
      ring: "#c74e22",
      messageSurface: "#e4eafa",
      messageForeground: "#171c2e",
      codeBackground: "#f0f3fb",
      sidebarForeground: "#1a1e2a",
      sidebarMutedForeground: "#5e6678",
      sidebarRowHover: "rgb(255 255 255 / 48%)",
      sidebarRowActive: "rgb(255 255 255 / 86%)",
      sidebarBorder: "rgb(255 255 255 / 60%)",
      scrollbarThumb: "rgb(90 104 140 / 24%)",
      scrollbarThumbHover: "rgb(90 104 140 / 38%)",
      info: "#4f6bed",
      infoForeground: "#3750c9",
      warning: "#ea7a28",
      warningForeground: "#b8500b",
      warningSurface: "rgb(234 122 40 / 10%)",
      success: "#16a34a",
      successForeground: "#127a39",
      diffAddition: "rgb(22 163 74 / 13%)",
      diffDeletion: "rgb(220 38 38 / 11%)",
      diffAdditionForeground: "#127a39",
      diffDeletionForeground: "#b91c1c",
    },
    {
      bgHex: "#11131b",
      background: "#11131b",
      sidebar: "#0c0f18",
      card: "#1c2233",
      surfaceRaised: "#22293e",
      popover: "#20273b",
      foreground: "#f0f3fa",
      mutedForeground: "#a3adc7",
      primary: "#f07c4e",
      primaryForeground: "#16100e",
      secondary: "#242b40",
      secondaryForeground: "#f0f3fa",
      muted: "#1f2638",
      accent: "#2b334c",
      accentForeground: "#f0f3fa",
      border: "#323b54",
      input: "#414c6b",
      ring: "#f07c4e",
      messageSurface: "#283150",
      messageForeground: "#f4f6fc",
      codeBackground: "#161b29",
      sidebarForeground: "#eef1f8",
      sidebarMutedForeground: "#8e98b0",
      sidebarRowHover: "rgb(255 255 255 / 7%)",
      sidebarRowActive: "rgb(255 255 255 / 12%)",
      sidebarBorder: "rgb(255 255 255 / 9%)",
      scrollbarThumb: "rgb(170 185 220 / 24%)",
      scrollbarThumbHover: "rgb(170 185 220 / 38%)",
      info: "#7c8ef7",
      infoForeground: "#98a7fb",
      warning: "#f59e0b",
      warningForeground: "#fbbf24",
      warningSurface: "rgb(245 158 11 / 14%)",
      success: "#34d399",
      successForeground: "#4ade80",
      diffAddition: "rgb(34 197 94 / 16%)",
      diffDeletion: "rgb(244 63 94 / 16%)",
      diffAdditionForeground: "#4ade80",
      diffDeletionForeground: "#fb7185",
    },
  ),
  builtIn(
    "parchment",
    "theme.name.parchment",
    "paper",
    {
      bgHex: "#f5edd8",
      background: "#f5edd8",
      sidebar: "#ece1c6",
      card: "#faf4e4",
      surfaceRaised: "#faf4e4",
      popover: "#fbf6e8",
      foreground: "#332a1e",
      mutedForeground: "#766750",
      primary: "#a86220",
      primaryForeground: "#fdf9ef",
      secondary: "#e9ddb9",
      secondaryForeground: "#332a1e",
      muted: "#ece2c7",
      accent: "#e2d4b0",
      accentForeground: "#332a1e",
      border: "#d9cba7",
      input: "#cab98f",
      ring: "#a86220",
      messageSurface: "#e8dcbe",
      messageForeground: "#332a1e",
      codeBackground: "#efe5cb",
      sidebarForeground: "#332a1e",
      sidebarMutedForeground: "#766750",
      sidebarRowHover: "#e2d5b3",
      sidebarRowActive: "#f7f0dd",
      sidebarBorder: "#d9cba7",
      scrollbarThumb: "#cfbf98",
      scrollbarThumbHover: "#b9a77d",
      infoForeground: "#335f86",
    },
    {
      bgHex: "#1f1b14",
      background: "#1f1b14",
      sidebar: "#18150f",
      card: "#282219",
      surfaceRaised: "#282219",
      popover: "#2b251b",
      foreground: "#eadfc9",
      mutedForeground: "#a8987e",
      primary: "#dfa04b",
      primaryForeground: "#1f1b14",
      secondary: "#30291e",
      secondaryForeground: "#eadfc9",
      muted: "#2b241a",
      accent: "#382f22",
      accentForeground: "#eadfc9",
      border: "#3b3224",
      input: "#4a3e2c",
      ring: "#dfa04b",
      messageSurface: "#31291d",
      messageForeground: "#eadfc9",
      codeBackground: "#252017",
      sidebarForeground: "#eadfc9",
      sidebarMutedForeground: "#a39379",
      sidebarRowHover: "#282219",
      sidebarRowActive: "#342c20",
      sidebarBorder: "#322a1e",
      scrollbarThumb: "#4d4231",
      scrollbarThumbHover: "#62553f",
    },
  ),
  builtIn(
    "solarized",
    "theme.name.solarized",
    "paper",
    {
      bgHex: "#fdf6e3",
      background: "#fdf6e3",
      sidebar: "#eee8d5",
      card: "#fffbf0",
      surfaceRaised: "#fffbf0",
      popover: "#fffcf2",
      foreground: "#3b4c52",
      mutedForeground: "#5c7179",
      primary: "#2074af",
      primaryForeground: "#fdf6e3",
      secondary: "#eee8d5",
      secondaryForeground: "#3b4c52",
      muted: "#f2ecda",
      accent: "#e6dfc9",
      accentForeground: "#073642",
      border: "#dfd7c0",
      input: "#cfc6ad",
      ring: "#2074af",
      messageSurface: "#eee8d5",
      messageForeground: "#3b4c52",
      codeBackground: "#f5eedb",
      sidebarForeground: "#3b4c52",
      sidebarMutedForeground: "#5c7179",
      sidebarRowHover: "#e5dec8",
      sidebarRowActive: "#fdf6e3",
      sidebarBorder: "#dfd7c0",
      scrollbarThumb: "#d6cdb3",
      scrollbarThumbHover: "#bfb597",
      infoForeground: "#1f6fa8",
    },
    {
      bgHex: "#002b36",
      background: "#002b36",
      sidebar: "#073642",
      card: "#06333f",
      surfaceRaised: "#073642",
      popover: "#093c49",
      foreground: "#eee8d5",
      mutedForeground: "#93a1a1",
      primary: "#2aa198",
      primaryForeground: "#002b36",
      secondary: "#0a3f4d",
      secondaryForeground: "#eee8d5",
      muted: "#073642",
      accent: "#0d4857",
      accentForeground: "#fdf6e3",
      border: "#114957",
      input: "#195a6b",
      ring: "#2aa198",
      messageSurface: "#0a3e4b",
      messageForeground: "#eee8d5",
      codeBackground: "#04303c",
      sidebarForeground: "#eee8d5",
      sidebarMutedForeground: "#93a1a1",
      sidebarRowHover: "#0c4250",
      sidebarRowActive: "#114e5e",
      sidebarBorder: "#104553",
      scrollbarThumb: "#1d5868",
      scrollbarThumbHover: "#2a6b7c",
      infoForeground: "#6cb6eb",
    },
  ),
  builtIn(
    "rose-pine",
    "theme.name.rosePine",
    "paper",
    {
      bgHex: "#faf4ed",
      background: "#faf4ed",
      sidebar: "#f2e9e1",
      card: "#fffaf3",
      surfaceRaised: "#fffaf3",
      popover: "#fffaf3",
      foreground: "#575279",
      mutedForeground: "#6e6a88",
      primary: "#b4637a",
      primaryForeground: "#fffaf3",
      secondary: "#f2e9e1",
      secondaryForeground: "#575279",
      muted: "#f4ede8",
      accent: "#dfdad9",
      accentForeground: "#575279",
      border: "#e4dcd5",
      input: "#d4cbc4",
      ring: "#b4637a",
      messageSurface: "#efe6de",
      messageForeground: "#575279",
      codeBackground: "#f5eee7",
      sidebarForeground: "#575279",
      sidebarMutedForeground: "#6e6a88",
      sidebarRowHover: "#e9dfd7",
      sidebarRowActive: "#fffaf3",
      sidebarBorder: "#e4dcd5",
      scrollbarThumb: "#dcd2ca",
      scrollbarThumbHover: "#c7bcb4",
      infoForeground: "#286983",
    },
    {
      bgHex: "#232136",
      background: "#232136",
      sidebar: "#1f1d2e",
      card: "#2a273f",
      surfaceRaised: "#2a273f",
      popover: "#2d2a45",
      foreground: "#e0def4",
      mutedForeground: "#908caa",
      primary: "#ea9a97",
      primaryForeground: "#232136",
      secondary: "#302d47",
      secondaryForeground: "#e0def4",
      muted: "#2a273f",
      accent: "#393552",
      accentForeground: "#e0def4",
      border: "#3d3958",
      input: "#4d486e",
      ring: "#ea9a97",
      messageSurface: "#312d4a",
      messageForeground: "#e0def4",
      codeBackground: "#27243b",
      sidebarForeground: "#e0def4",
      sidebarMutedForeground: "#908caa",
      sidebarRowHover: "#2a273f",
      sidebarRowActive: "#34304c",
      sidebarBorder: "#34304b",
      scrollbarThumb: "#47426a",
      scrollbarThumbHover: "#59537f",
      infoForeground: "#9ccfd8",
    },
  ),
  builtIn(
    "sakura",
    "theme.name.sakura",
    "vivid",
    {
      bgHex: "#fdf5f8",
      background: "#fdf5f8",
      sidebar: "#f7e9ef",
      card: "#fffafd",
      surfaceRaised: "#ffffff",
      popover: "#fffafd",
      foreground: "#2c1824",
      mutedForeground: "#7c5a6c",
      primary: "#d5336d",
      primaryForeground: "#ffffff",
      secondary: "#f6e7ee",
      secondaryForeground: "#2c1824",
      muted: "#f8ecf1",
      accent: "#f3dee8",
      accentForeground: "#2c1824",
      border: "#ebd2de",
      input: "#dfc0cf",
      ring: "#d5336d",
      messageSurface: "#f7dfe9",
      messageForeground: "#2c1824",
      codeBackground: "#f8eef2",
      sidebarForeground: "#2c1824",
      sidebarMutedForeground: "#7c5a6c",
      sidebarRowHover: "rgb(255 255 255 / 50%)",
      sidebarRowActive: "rgb(255 255 255 / 88%)",
      sidebarBorder: "rgb(255 255 255 / 62%)",
      info: "#8b5cf6",
      infoForeground: "#6d28d9",
      warning: "#e87a24",
      warningForeground: "#b8500b",
      success: "#16a34a",
      successForeground: "#127a39",
    },
    {
      bgHex: "#181018",
      background: "#181018",
      sidebar: "#120b13",
      card: "#261927",
      surfaceRaised: "#2e1f30",
      popover: "#2b1d2d",
      foreground: "#faedf4",
      mutedForeground: "#c29eb2",
      primary: "#f472a1",
      primaryForeground: "#1c0e16",
      secondary: "#312032",
      secondaryForeground: "#faedf4",
      muted: "#2b1c2c",
      accent: "#39253b",
      accentForeground: "#faedf4",
      border: "#442c47",
      input: "#57395b",
      ring: "#f472a1",
      messageSurface: "#3d243b",
      messageForeground: "#fdf2f8",
      codeBackground: "#1e1420",
      sidebarForeground: "#faedf4",
      sidebarMutedForeground: "#b591a5",
      sidebarRowHover: "rgb(255 255 255 / 7%)",
      sidebarRowActive: "rgb(255 255 255 / 12%)",
      sidebarBorder: "rgb(255 255 255 / 9%)",
      info: "#c084fc",
      infoForeground: "#d8b4fe",
      warning: "#f59e0b",
      warningForeground: "#fbbf24",
      success: "#34d399",
      successForeground: "#4ade80",
    },
  ),
  builtIn(
    "matcha",
    "theme.name.matcha",
    "vivid",
    {
      bgHex: "#f3f8f4",
      background: "#f3f8f4",
      sidebar: "#e6f1e9",
      card: "#fcfffd",
      surfaceRaised: "#ffffff",
      popover: "#fcfffd",
      foreground: "#16261d",
      mutedForeground: "#506e5d",
      primary: "#1d8456",
      primaryForeground: "#ffffff",
      secondary: "#e5f0e8",
      secondaryForeground: "#16261d",
      muted: "#eaf3ed",
      accent: "#dcebe1",
      accentForeground: "#16261d",
      border: "#cbe0d2",
      input: "#b8d2c1",
      ring: "#1d8456",
      messageSurface: "#dceddf",
      messageForeground: "#15251c",
      codeBackground: "#ecf4ee",
      sidebarForeground: "#16261d",
      sidebarMutedForeground: "#506e5d",
      sidebarRowHover: "rgb(255 255 255 / 48%)",
      sidebarRowActive: "rgb(255 255 255 / 88%)",
      sidebarBorder: "rgb(255 255 255 / 60%)",
      info: "#0d9488",
      infoForeground: "#0f766e",
      warning: "#d97706",
      warningForeground: "#b45309",
      success: "#16a34a",
      successForeground: "#15803d",
    },
    {
      bgHex: "#0e1612",
      background: "#0e1612",
      sidebar: "#09100d",
      card: "#16241d",
      surfaceRaised: "#1b2c24",
      popover: "#192821",
      foreground: "#e8f5ee",
      mutedForeground: "#8fb09f",
      primary: "#4ade9c",
      primaryForeground: "#0b1a13",
      secondary: "#1e3027",
      secondaryForeground: "#e8f5ee",
      muted: "#192820",
      accent: "#243a2f",
      accentForeground: "#e8f5ee",
      border: "#2b4538",
      input: "#375747",
      ring: "#4ade9c",
      messageSurface: "#1f3a2d",
      messageForeground: "#ecfdf5",
      codeBackground: "#121d17",
      sidebarForeground: "#e8f5ee",
      sidebarMutedForeground: "#84a493",
      sidebarRowHover: "rgb(255 255 255 / 7%)",
      sidebarRowActive: "rgb(255 255 255 / 12%)",
      sidebarBorder: "rgb(255 255 255 / 9%)",
      info: "#2dd4bf",
      infoForeground: "#5eead4",
      warning: "#fbbf24",
      warningForeground: "#fcd34d",
      success: "#4ade80",
      successForeground: "#86efac",
    },
  ),
  builtIn(
    "cobalt",
    "theme.name.cobalt",
    "vivid",
    {
      bgHex: "#f2f6fd",
      background: "#f2f6fd",
      sidebar: "#e5eefb",
      card: "#fcfeff",
      surfaceRaised: "#ffffff",
      popover: "#fcfeff",
      foreground: "#121f38",
      mutedForeground: "#4f6488",
      primary: "#2563eb",
      primaryForeground: "#ffffff",
      secondary: "#e4edfa",
      secondaryForeground: "#121f38",
      muted: "#eaf1fb",
      accent: "#dae6f9",
      accentForeground: "#121f38",
      border: "#c8d9f4",
      input: "#b2c9ee",
      ring: "#2563eb",
      messageSurface: "#dce8fc",
      messageForeground: "#12203b",
      codeBackground: "#ebf2fc",
      sidebarForeground: "#121f38",
      sidebarMutedForeground: "#4f6488",
      sidebarRowHover: "rgb(255 255 255 / 48%)",
      sidebarRowActive: "rgb(255 255 255 / 88%)",
      sidebarBorder: "rgb(255 255 255 / 62%)",
      info: "#0284c7",
      infoForeground: "#0369a1",
      warning: "#e07a24",
      warningForeground: "#b45309",
      success: "#16a34a",
      successForeground: "#127a39",
    },
    {
      bgHex: "#0b1220",
      background: "#0b1220",
      sidebar: "#070c17",
      card: "#142038",
      surfaceRaised: "#192845",
      popover: "#172540",
      foreground: "#e8f0fe",
      mutedForeground: "#8fa4c9",
      primary: "#56b4ff",
      primaryForeground: "#071426",
      secondary: "#1b2a47",
      secondaryForeground: "#e8f0fe",
      muted: "#16233d",
      accent: "#213356",
      accentForeground: "#e8f0fe",
      border: "#283e66",
      input: "#365184",
      ring: "#56b4ff",
      messageSurface: "#1e3259",
      messageForeground: "#eff6ff",
      codeBackground: "#101a2e",
      sidebarForeground: "#e8f0fe",
      sidebarMutedForeground: "#8298bd",
      sidebarRowHover: "rgb(255 255 255 / 7%)",
      sidebarRowActive: "rgb(255 255 255 / 12%)",
      sidebarBorder: "rgb(255 255 255 / 9%)",
      info: "#38bdf8",
      infoForeground: "#7dd3fc",
      warning: "#fbbf24",
      warningForeground: "#fcd34d",
      success: "#34d399",
      successForeground: "#4ade80",
    },
  ),
  builtIn(
    "amber",
    "theme.name.amber",
    "vivid",
    {
      bgHex: "#fcf6ef",
      background: "#fcf6ef",
      sidebar: "#f4eadc",
      card: "#fffcf8",
      surfaceRaised: "#ffffff",
      popover: "#fffcf8",
      foreground: "#2b1d12",
      mutedForeground: "#7b6049",
      primary: "#bd5521",
      primaryForeground: "#ffffff",
      secondary: "#f3e8d8",
      secondaryForeground: "#2b1d12",
      muted: "#f7eee1",
      accent: "#eedfc9",
      accentForeground: "#2b1d12",
      border: "#e3cfb4",
      input: "#d5bc9b",
      ring: "#bd5521",
      messageSurface: "#f5e3cd",
      messageForeground: "#2b1d12",
      codeBackground: "#f7efe4",
      sidebarForeground: "#2b1d12",
      sidebarMutedForeground: "#7b6049",
      sidebarRowHover: "rgb(255 255 255 / 48%)",
      sidebarRowActive: "rgb(255 255 255 / 88%)",
      sidebarBorder: "rgb(255 255 255 / 60%)",
      info: "#2563eb",
      infoForeground: "#1d4ed8",
      warning: "#d97706",
      warningForeground: "#b45309",
      success: "#16a34a",
      successForeground: "#15803d",
    },
    {
      bgHex: "#16110d",
      background: "#16110d",
      sidebar: "#100c09",
      card: "#241b15",
      surfaceRaised: "#2c221a",
      popover: "#281f18",
      foreground: "#f7eee4",
      mutedForeground: "#ba9f88",
      primary: "#f59e0b",
      primaryForeground: "#1a1106",
      secondary: "#2f231b",
      secondaryForeground: "#f7eee4",
      muted: "#281f17",
      accent: "#382a20",
      accentForeground: "#f7eee4",
      border: "#443226",
      input: "#574030",
      ring: "#f59e0b",
      messageSurface: "#3a291c",
      messageForeground: "#fff7ed",
      codeBackground: "#1c1510",
      sidebarForeground: "#f7eee4",
      sidebarMutedForeground: "#ab9079",
      sidebarRowHover: "rgb(255 255 255 / 7%)",
      sidebarRowActive: "rgb(255 255 255 / 12%)",
      sidebarBorder: "rgb(255 255 255 / 9%)",
      info: "#60a5fa",
      infoForeground: "#93c5fd",
      warning: "#fbbf24",
      warningForeground: "#fcd34d",
      success: "#34d399",
      successForeground: "#4ade80",
    },
  ),
  builtIn(
    "sunset-glass",
    "theme.name.sunsetGlass",
    "wallpaper",
    {
      bgHex: "#faf2ef",
      background: "#faf2ef",
      sidebar: "#f6e7e4",
      card: "#fffaf8",
      surfaceRaised: "#ffffff",
      popover: "#fffaf8",
      foreground: "#271b24",
      mutedForeground: "#735b67",
      primary: "#d73b24",
      primaryForeground: "#ffffff",
      secondary: "#f4e5e1",
      secondaryForeground: "#271b24",
      muted: "#f7ece9",
      accent: "#f0dcd9",
      accentForeground: "#271b24",
      border: "#e5cfcb",
      input: "#d6bbb7",
      ring: "#d73b24",
      messageSurface: "#f6e1dc",
      messageForeground: "#271b24",
      codeBackground: "#f8efec",
      sidebarForeground: "#271b24",
      sidebarMutedForeground: "#6b5460",
      sidebarRowHover: "rgb(255 255 255 / 45%)",
      sidebarRowActive: "rgb(255 255 255 / 86%)",
      sidebarBorder: "rgb(255 255 255 / 58%)",
      info: "#6366f1",
      infoForeground: "#4338ca",
      warning: "#ea7a28",
      warningForeground: "#b8500b",
      success: "#16a34a",
      successForeground: "#127a39",
      diffAddition: "rgb(22 163 74 / 13%)",
      diffDeletion: "rgb(220 38 38 / 11%)",
      diffAdditionForeground: "#127a39",
      diffDeletionForeground: "#b91c1c",
    },
    {
      bgHex: "#1c1522",
      background: "#1c1522",
      sidebar: "#15101b",
      card: "#2a1f33",
      surfaceRaised: "#32253d",
      popover: "#2e2238",
      foreground: "#f8eff3",
      mutedForeground: "#c1a7b8",
      primary: "#f28467",
      primaryForeground: "#1c1012",
      secondary: "#33263e",
      secondaryForeground: "#f8eff3",
      muted: "#2d2236",
      accent: "#3d2d4a",
      accentForeground: "#f8eff3",
      border: "#483556",
      input: "#5b446c",
      ring: "#f28467",
      messageSurface: "#422b3e",
      messageForeground: "#fff5f7",
      codeBackground: "#201729",
      sidebarForeground: "#f8eff3",
      sidebarMutedForeground: "#baa0b2",
      sidebarRowHover: "rgb(255 255 255 / 8%)",
      sidebarRowActive: "rgb(255 255 255 / 14%)",
      sidebarBorder: "rgb(255 255 255 / 10%)",
      info: "#818cf8",
      infoForeground: "#a5b4fc",
      warning: "#fbbf24",
      warningForeground: "#fcd34d",
      success: "#34d399",
      successForeground: "#4ade80",
      diffAddition: "rgb(34 197 94 / 16%)",
      diffDeletion: "rgb(244 63 94 / 16%)",
      diffAdditionForeground: "#4ade80",
      diffDeletionForeground: "#fb7185",
    },
    sunsetWallpaper,
  ),
  builtIn(
    "fjord-mist",
    "theme.name.fjordMist",
    "wallpaper",
    {
      bgHex: "#f1f6f8",
      background: "#f1f6f8",
      sidebar: "#e3edf1",
      card: "#fbfeff",
      surfaceRaised: "#ffffff",
      popover: "#fbfeff",
      foreground: "#17252e",
      mutedForeground: "#4f6876",
      primary: "#c2512c",
      primaryForeground: "#ffffff",
      secondary: "#e2ecef",
      secondaryForeground: "#17252e",
      muted: "#e8f1f4",
      accent: "#d9e6eb",
      accentForeground: "#17252e",
      border: "#c5d8e0",
      input: "#b1c9d4",
      ring: "#c2512c",
      messageSurface: "#dce8ee",
      messageForeground: "#14222b",
      codeBackground: "#e9f2f5",
      sidebarForeground: "#17252e",
      sidebarMutedForeground: "#4c6573",
      sidebarRowHover: "rgb(255 255 255 / 45%)",
      sidebarRowActive: "rgb(255 255 255 / 86%)",
      sidebarBorder: "rgb(255 255 255 / 58%)",
      info: "#0e7490",
      infoForeground: "#0e7490",
      warning: "#d97706",
      warningForeground: "#b45309",
      success: "#16a34a",
      successForeground: "#15803d",
      diffAddition: "rgb(22 163 74 / 13%)",
      diffDeletion: "rgb(220 38 38 / 11%)",
      diffAdditionForeground: "#127a39",
      diffDeletionForeground: "#b91c1c",
    },
    {
      bgHex: "#111b22",
      background: "#111b22",
      sidebar: "#0c141a",
      card: "#1a2a35",
      surfaceRaised: "#203340",
      popover: "#1d2f3b",
      foreground: "#eaf2f6",
      mutedForeground: "#9bb3c2",
      primary: "#e89274",
      primaryForeground: "#18100d",
      secondary: "#223644",
      secondaryForeground: "#eaf2f6",
      muted: "#1c2d39",
      accent: "#294050",
      accentForeground: "#eaf2f6",
      border: "#324c5f",
      input: "#406077",
      ring: "#e89274",
      messageSurface: "#263f4e",
      messageForeground: "#f0f9ff",
      codeBackground: "#142029",
      sidebarForeground: "#eaf2f6",
      sidebarMutedForeground: "#90a8b8",
      sidebarRowHover: "rgb(255 255 255 / 8%)",
      sidebarRowActive: "rgb(255 255 255 / 14%)",
      sidebarBorder: "rgb(255 255 255 / 10%)",
      info: "#38bdf8",
      infoForeground: "#7dd3fc",
      warning: "#fbbf24",
      warningForeground: "#fcd34d",
      success: "#34d399",
      successForeground: "#4ade80",
      diffAddition: "rgb(34 197 94 / 16%)",
      diffDeletion: "rgb(244 63 94 / 16%)",
      diffAdditionForeground: "#4ade80",
      diffDeletionForeground: "#fb7185",
    },
    fjordWallpaper,
  ),
  builtIn(
    "aurora-glass",
    "theme.name.auroraGlass",
    "wallpaper",
    {
      bgHex: "#f3f6fc",
      background: "#f3f6fc",
      sidebar: "#e6edf9",
      card: "#fcfdff",
      surfaceRaised: "#ffffff",
      popover: "#fcfdff",
      foreground: "#141c2e",
      mutedForeground: "#4e5f80",
      primary: "#c84d21",
      primaryForeground: "#ffffff",
      secondary: "#e5ecf8",
      secondaryForeground: "#141c2e",
      muted: "#ebf1fa",
      accent: "#dce5f6",
      accentForeground: "#141c2e",
      border: "#c8d6ef",
      input: "#b3c6e6",
      ring: "#c84d21",
      messageSurface: "#dde7f8",
      messageForeground: "#121b2e",
      codeBackground: "#ecf2fb",
      sidebarForeground: "#141c2e",
      sidebarMutedForeground: "#4e5f80",
      sidebarRowHover: "rgb(255 255 255 / 45%)",
      sidebarRowActive: "rgb(255 255 255 / 86%)",
      sidebarBorder: "rgb(255 255 255 / 60%)",
      info: "#0284c7",
      infoForeground: "#0369a1",
      warning: "#ea7a28",
      warningForeground: "#b8500b",
      success: "#16a34a",
      successForeground: "#127a39",
      diffAddition: "rgb(22 163 74 / 13%)",
      diffDeletion: "rgb(220 38 38 / 11%)",
      diffAdditionForeground: "#127a39",
      diffDeletionForeground: "#b91c1c",
    },
    {
      bgHex: "#0d1323",
      background: "#0d1323",
      sidebar: "#080d1a",
      card: "#17223d",
      surfaceRaised: "#1d2b4c",
      popover: "#1a2745",
      foreground: "#edf2fc",
      mutedForeground: "#99add0",
      primary: "#f08b5c",
      primaryForeground: "#16100b",
      secondary: "#1f2e52",
      secondaryForeground: "#edf2fc",
      muted: "#192644",
      accent: "#263761",
      accentForeground: "#edf2fc",
      border: "#2e4273",
      input: "#3d5692",
      ring: "#f08b5c",
      messageSurface: "#233660",
      messageForeground: "#f3f7ff",
      codeBackground: "#121b31",
      sidebarForeground: "#edf2fc",
      sidebarMutedForeground: "#8da2c6",
      sidebarRowHover: "rgb(255 255 255 / 8%)",
      sidebarRowActive: "rgb(255 255 255 / 14%)",
      sidebarBorder: "rgb(255 255 255 / 10%)",
      info: "#38bdf8",
      infoForeground: "#7dd3fc",
      warning: "#fbbf24",
      warningForeground: "#fcd34d",
      success: "#34d399",
      successForeground: "#4ade80",
      diffAddition: "rgb(34 197 94 / 16%)",
      diffDeletion: "rgb(244 63 94 / 16%)",
      diffAdditionForeground: "#4ade80",
      diffDeletionForeground: "#fb7185",
    },
    auroraWallpaper,
  ),
];

export const DEFAULT_THEME_ID = "paper";

export function findBuiltInTheme(id: string | undefined): BuiltInTheme | undefined {
  return BUILT_IN_THEMES.find((theme) => theme.id === id);
}

export type ResolvedTheme = { kind: "builtin"; theme: BuiltInTheme } | { kind: "custom"; theme: CustomTheme };

export function resolveTheme(id: string | undefined, custom: readonly CustomTheme[]): ResolvedTheme {
  const builtin = findBuiltInTheme(id);
  if (builtin) return { kind: "builtin", theme: builtin };
  const found = custom.find((theme) => theme.id === id);
  if (found) return { kind: "custom", theme: found };
  return { kind: "builtin", theme: findBuiltInTheme(DEFAULT_THEME_ID)! };
}

/** The mode a theme renders in: single-appearance custom themes always use their own. */
export function themeMode(resolved: ResolvedTheme, preferred: ThemeMode): ThemeMode {
  if (resolved.kind === "custom" && resolved.theme.appearance !== "both") return resolved.theme.appearance;
  return preferred;
}

export function customSeed(theme: CustomTheme, mode: ThemeMode): CustomThemeSeed {
  const seed = theme[mode] ?? theme[mode === "dark" ? "light" : "dark"];
  return seed ?? seedFromTokens(findBuiltInTheme(DEFAULT_THEME_ID)![mode]);
}

export function customTokens(theme: CustomTheme, mode: ThemeMode): ThemePaletteTokens {
  return deriveTokensFromSeed(customSeed(theme, mode), mode, theme.overrides?.[mode]);
}

export function themeTokens(resolved: ResolvedTheme, mode: ThemeMode): ThemePaletteTokens {
  return resolved.kind === "builtin" ? resolved.theme[mode] : customTokens(resolved.theme, mode);
}

export function seedFromTokens(tokens: ThemePaletteTokens): CustomThemeSeed {
  const hex = (color: string) => resolveColorHex(color) ?? color;
  return {
    background: hex(tokens.background),
    sidebar: hex(tokens.sidebar),
    primary: hex(tokens.primary),
    foreground: hex(tokens.foreground),
    card: hex(tokens.card),
    messageSurface: hex(tokens.messageSurface),
  };
}

function withoutSeedRoles(tokens: ThemePaletteTokens): Partial<ThemePaletteTokens> {
  const rest: Partial<ThemePaletteTokens> = { ...tokens };
  delete rest.bgHex;
  for (const role of SEED_ROLES) delete rest[role];
  return rest;
}

export function newThemeId() {
  return `custom-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** A custom copy of a built-in theme that keeps every role of both variants. */
export function customFromBuiltIn(theme: BuiltInTheme, name: string): CustomTheme {
  return {
    id: newThemeId(),
    name,
    appearance: "both",
    light: seedFromTokens(theme.light),
    dark: seedFromTokens(theme.dark),
    overrides: { light: withoutSeedRoles(theme.light), dark: withoutSeedRoles(theme.dark) },
  };
}

/** Applies a seed colour change and drops overrides that were tuned for the previous seed. */
export function withSeedColor(theme: CustomTheme, mode: ThemeMode, role: SeedRole, color: string): CustomTheme {
  const seed = { ...customSeed(theme, mode), [role]: color };
  const overrides = theme.overrides?.[mode] ? { ...theme.overrides[mode] } : undefined;
  if (overrides) {
    delete overrides[role];
    for (const dependent of SEED_DEPENDENTS[role]) delete overrides[dependent];
  }
  return { ...theme, [mode]: seed, overrides: { ...theme.overrides, [mode]: overrides } };
}

let probe: CanvasRenderingContext2D | null | undefined;
const hexCache = new Map<string, string | null>();

/** Resolves any safe CSS colour to an opaque `#rrggbb` by painting it (blended over white). */
export function resolveColorHex(color: string): string | null {
  const value = color.trim();
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
  if (hexCache.has(value)) return hexCache.get(value)!;
  let result: string | null = null;
  if (isSafeColor(value) && typeof document !== "undefined") {
    probe ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (probe) {
      probe.clearRect(0, 0, 1, 1);
      probe.fillStyle = "#ffffff";
      probe.fillRect(0, 0, 1, 1);
      probe.fillStyle = "#010203";
      probe.fillStyle = value;
      const applied = probe.fillStyle;
      if (applied !== "#010203" || /^#010203$/i.test(value)) {
        probe.fillRect(0, 0, 1, 1);
        const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
        result = `#${[r, g, b].map((channel) => channel!.toString(16).padStart(2, "0")).join("")}`;
      }
    }
  }
  hexCache.set(value, result);
  return result;
}

const UNSAFE_COLOR = /(?:var|url|attr|env|expression|image|calc)\s*\(|[;{}<>"'\\@!]/i;

/** True for plain colour values. Rejects anything that could reach beyond a colour (variables,
 * URLs, declarations) even where `CSS.supports` would accept it. */
export function isSafeColor(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120 || UNSAFE_COLOR.test(trimmed)) return false;
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function") return /^#[0-9a-f]{3,8}$/i.test(trimmed);
  return CSS.supports("color", trimmed);
}

export function exportThemeJson(theme: CustomTheme | BuiltInTheme): string {
  const custom = "nameKey" in theme ? customFromBuiltIn(theme, theme.id) : theme;
  const out: Record<string, unknown> = { version: 1, format: "lunee-theme", name: custom.name, appearance: custom.appearance };
  if (custom.appearance !== "dark" && custom.light) out.light = custom.light;
  if (custom.appearance !== "light" && custom.dark) out.dark = custom.dark;
  const overrides: Partial<Record<ThemeMode, Partial<ThemePaletteTokens>>> = {};
  for (const mode of ["light", "dark"] as const) {
    if (custom.appearance !== "both" && custom.appearance !== mode) continue;
    const entries = Object.entries(custom.overrides?.[mode] ?? {}).filter(([key]) => key !== "bgHex");
    if (entries.length > 0) overrides[mode] = Object.fromEntries(entries);
  }
  if (Object.keys(overrides).length > 0) out.overrides = overrides;
  return JSON.stringify(out, null, 2);
}

const T3_KEYS: Record<string, ThemeColorRole> = {
  canvas: "background",
  background: "background",
  sidebar: "sidebar",
  surface: "card",
  card: "card",
  surfaceRaised: "surfaceRaised",
  surfaceOverlay: "popover",
  popover: "popover",
  text: "foreground",
  foreground: "foreground",
  textMuted: "mutedForeground",
  mutedForeground: "mutedForeground",
  accent: "primary",
  primary: "primary",
  accentForeground: "primaryForeground",
  primaryForeground: "primaryForeground",
  secondary: "secondary",
  secondaryForeground: "secondaryForeground",
  muted: "muted",
  hover: "accent",
  border: "border",
  input: "input",
  ring: "ring",
  focusRing: "ring",
  messageSurface: "messageSurface",
  messageForeground: "messageForeground",
  messageText: "messageForeground",
  codeBackground: "codeBackground",
  sidebarForeground: "sidebarForeground",
  sidebarMutedForeground: "sidebarMutedForeground",
  sidebarRowHover: "sidebarRowHover",
  sidebarRowActive: "sidebarRowActive",
  sidebarBorder: "sidebarBorder",
  danger: "error",
  destructive: "error",
  error: "error",
  warning: "warning",
  success: "success",
  info: "info",
};

const LUNEE_ROLES = new Set<string>(COLOR_ROLES);

type ParseResult = { ok: true; theme: CustomTheme } | { ok: false; error: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function readColors(source: unknown, keys: Record<string, ThemeColorRole> | null, invalid: string[]): Partial<ThemePaletteTokens> {
  const out: Partial<ThemePaletteTokens> = {};
  if (!isRecord(source)) return out;
  for (const [key, value] of Object.entries(source)) {
    const role = keys ? (keys[key] ?? (LUNEE_ROLES.has(key) ? (key as ThemeColorRole) : undefined)) : LUNEE_ROLES.has(key) ? (key as ThemeColorRole) : undefined;
    if (!role) continue;
    if (isSafeColor(value)) out[role] = value.trim();
    else invalid.push(key);
  }
  return out;
}

function seedFrom(tokens: Partial<ThemePaletteTokens>, mode: ThemeMode): CustomThemeSeed | null {
  if (!tokens.background || !tokens.foreground) return null;
  const full = completeTokens({ ...tokens, background: tokens.background, foreground: tokens.foreground, primary: tokens.primary ?? (mode === "dark" ? "#6b8cff" : "#2563eb") }, mode);
  const keep = (color: string) => (/^color-mix\(/.test(color) ? (resolveColorHex(color) ?? color) : color);
  return {
    background: full.background,
    sidebar: keep(full.sidebar),
    primary: full.primary,
    foreground: full.foreground,
    card: keep(full.card),
    messageSurface: keep(full.messageSurface),
  };
}

function overridesFrom(tokens: Partial<ThemePaletteTokens>): Partial<ThemePaletteTokens> | undefined {
  const rest: Partial<ThemePaletteTokens> = { ...tokens };
  for (const role of SEED_ROLES) delete rest[role];
  delete rest.bgHex;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function readSeed(source: unknown, invalid: string[], mode: ThemeMode): CustomThemeSeed | null {
  if (!isRecord(source)) return null;
  return seedFrom(readColors(source, null, invalid), mode);
}

function appearanceOf(value: unknown, hasLight: boolean, hasDark: boolean): ThemeAppearance {
  if (value === "light" || value === "dark" || value === "both") {
    if (value === "both" && !(hasLight && hasDark)) return hasLight ? "light" : "dark";
    if (value === "light" && !hasLight) return "dark";
    if (value === "dark" && !hasDark) return "light";
    return value;
  }
  if (hasLight && hasDark) return "both";
  return hasDark ? "dark" : "light";
}

function themeName(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 60) : "Imported theme";
}

function parseT3(data: Record<string, unknown>, invalid: string[]): ParseResult {
  const base = readColors(data.colors, T3_KEYS, invalid);
  const variants = isRecord(data.variants) ? data.variants : {};
  const variant = (mode: ThemeMode) => {
    const entry = variants[mode];
    return readColors(isRecord(entry) && isRecord(entry.colors) ? entry.colors : entry, T3_KEYS, invalid);
  };
  const declared = data.appearance;
  const tokens: Partial<Record<ThemeMode, Partial<ThemePaletteTokens>>> = {};
  for (const mode of ["light", "dark"] as const) {
    const own = variant(mode);
    const baseApplies = declared === mode || declared === "both" || declared === undefined || declared === "system" || Object.keys(own).length > 0;
    const merged = own.background ? own : { ...(baseApplies ? base : {}), ...own };
    if (merged.background && merged.foreground) tokens[mode] = merged;
  }
  if (declared === "light" && !variants.dark) delete tokens.dark;
  if (declared === "dark" && !variants.light) delete tokens.light;
  if (declared === undefined && !variants.light && !variants.dark && tokens.light && tokens.dark) {
    const lightBg = resolveColorHex(tokens.light.background!);
    const l = lightBg ? luminance(lightBg) : null;
    if (l !== null && l < 0.2) delete tokens.light;
    else delete tokens.dark;
  }
  const light = tokens.light ? seedFrom(tokens.light, "light") : null;
  const dark = tokens.dark ? seedFrom(tokens.dark, "dark") : null;
  if (!light && !dark) return { ok: false, error: "missing" };
  const overrides: CustomTheme["overrides"] = {};
  if (tokens.light && light) overrides.light = overridesFrom(tokens.light);
  if (tokens.dark && dark) overrides.dark = overridesFrom(tokens.dark);
  return {
    ok: true,
    theme: {
      id: newThemeId(),
      name: themeName(data.name),
      appearance: appearanceOf(declared, !!light, !!dark),
      ...(light ? { light } : {}),
      ...(dark ? { dark } : {}),
      overrides,
    },
  };
}

function parseLunee(data: Record<string, unknown>, invalid: string[]): ParseResult {
  const shared = readSeed(data.seed, invalid, data.appearance === "dark" ? "dark" : "light");
  let light = readSeed(data.light, invalid, "light");
  let dark = readSeed(data.dark, invalid, "dark");
  if (shared) {
    if (data.appearance === "dark") dark ??= shared;
    else light ??= shared;
  }
  if (!light && !dark) return { ok: false, error: "missing" };
  const overrides: CustomTheme["overrides"] = {};
  if (isRecord(data.overrides)) {
    for (const mode of ["light", "dark"] as const) {
      const read = readColors(data.overrides[mode], null, invalid);
      delete read.bgHex;
      if (Object.keys(read).length > 0) overrides[mode] = read;
    }
  }
  return {
    ok: true,
    theme: {
      id: newThemeId(),
      name: themeName(data.name),
      appearance: appearanceOf(data.appearance, !!light, !!dark),
      ...(light ? { light } : {}),
      ...(dark ? { dark } : {}),
      overrides,
    },
  };
}

/** Parses Lunee theme JSON or a T3 Code ThemeFile v1. Error strings are codes for the UI to
 * translate: `json`, `shape`, `version`, `missing`, `invalid:<keys>`. Raw `css` is ignored. */
export function parseThemeJson(raw: string): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: "json" };
  }
  if (!isRecord(data)) return { ok: false, error: "shape" };
  if (data.version !== undefined && data.version !== 1) return { ok: false, error: "version" };
  const invalid: string[] = [];
  const result = "colors" in data || "variants" in data ? parseT3(data, invalid) : parseLunee(data, invalid);
  if (!result.ok && invalid.length > 0) return { ok: false, error: `invalid:${[...new Set(invalid)].slice(0, 6).join(", ")}` };
  return result;
}

/** Normalises a stored custom theme, dropping anything that is not a safe colour. */
export function sanitizeCustomTheme(value: unknown): CustomTheme | null {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) return null;
  const invalid: string[] = [];
  const light = readSeed(value.light, invalid, "light");
  const dark = readSeed(value.dark, invalid, "dark");
  if (!light && !dark) return null;
  const overrides: CustomTheme["overrides"] = {};
  if (isRecord(value.overrides)) {
    for (const mode of ["light", "dark"] as const) {
      const read = readColors(value.overrides[mode], null, invalid);
      delete read.bgHex;
      if (Object.keys(read).length > 0) overrides[mode] = read;
    }
  }
  return {
    id: value.id,
    name: themeName(value.name),
    appearance: appearanceOf(value.appearance, !!light, !!dark),
    ...(light ? { light } : {}),
    ...(dark ? { dark } : {}),
    overrides,
  };
}

/** Writes a palette onto the root element; `null` restores the stylesheet defaults. */
export function writeTokens(root: HTMLElement, tokens: ThemePaletteTokens | null) {
  for (const name of MANAGED_VARS) root.style.removeProperty(name);
  if (!tokens) return;
  for (const role of COLOR_ROLES) {
    const value = tokens[role];
    if (!value) continue;
    for (const name of TOKEN_VARS[role]) root.style.setProperty(name, value);
  }
}
