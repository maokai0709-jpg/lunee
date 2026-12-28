export const DEFAULT_SANS_FONT_STACK =
  'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, "PingFang SC", "Microsoft YaHei UI", sans-serif';

export const DEFAULT_MONO_FONT_STACK =
  '"SFMono-Regular", Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", "PingFang SC", "Microsoft YaHei UI", monospace';

export const DEFAULT_SERIF_FONT_STACK =
  '"Iowan Old Style", "Georgia", "Noto Serif SC", "Songti SC", "STSong", serif';

export interface FontPreset {
  family: string;
  label: string;
  bundled?: boolean;
}

export const SANS_FONT_PRESETS: readonly FontPreset[] = [
  { family: "Inter Variable", label: "Inter", bundled: true },
  { family: "PingFang SC", label: "PingFang SC" },
  { family: "Hiragino Sans GB", label: "Hiragino Sans GB" },
  { family: "Microsoft YaHei UI", label: "Microsoft YaHei UI" },
  { family: "Microsoft YaHei", label: "Microsoft YaHei" },
  { family: "Noto Sans SC", label: "Noto Sans SC" },
  { family: "Noto Sans CJK SC", label: "Noto Sans CJK SC" },
  { family: "Source Han Sans SC", label: "Source Han Sans SC" },
  { family: "Sarasa Gothic SC", label: "Sarasa Gothic SC" },
  { family: "MiSans", label: "MiSans" },
  { family: "HarmonyOS Sans SC", label: "HarmonyOS Sans SC" },
  { family: "SF Pro Text", label: "SF Pro Text" },
  { family: "Segoe UI", label: "Segoe UI" },
  { family: "Roboto", label: "Roboto" },
  { family: "Helvetica Neue", label: "Helvetica Neue" },
  { family: "Arial", label: "Arial" },
];

export const MONO_FONT_PRESETS: readonly FontPreset[] = [
  { family: "SF Mono", label: "SF Mono" },
  { family: "Menlo", label: "Menlo" },
  { family: "Monaco", label: "Monaco" },
  { family: "JetBrains Mono", label: "JetBrains Mono" },
  { family: "Fira Code", label: "Fira Code" },
  { family: "Cascadia Code", label: "Cascadia Code" },
  { family: "Cascadia Mono", label: "Cascadia Mono" },
  { family: "Maple Mono", label: "Maple Mono" },
  { family: "Sarasa Mono SC", label: "Sarasa Mono SC" },
  { family: "Noto Sans Mono CJK SC", label: "Noto Sans Mono CJK SC" },
  { family: "Source Code Pro", label: "Source Code Pro" },
  { family: "Ubuntu Mono", label: "Ubuntu Mono" },
  { family: "Consolas", label: "Consolas" },
  { family: "Courier New", label: "Courier New" },
];

const BUNDLED_FONT_FAMILIES = new Set(
  [...SANS_FONT_PRESETS, ...MONO_FONT_PRESETS]
    .filter((preset) => preset.bundled)
    .map((preset) => preset.family.toLowerCase()),
);

export function isBundledFontFamily(family: string): boolean {
  return BUNDLED_FONT_FAMILIES.has(family.trim().toLowerCase());
}

export function fontPresetLabel(family: string): string | null {
  const key = family.trim().toLowerCase();
  const match = [...SANS_FONT_PRESETS, ...MONO_FONT_PRESETS].find((preset) => preset.family.toLowerCase() === key);
  return match?.label ?? null;
}

function quoteFontFamilyName(name: string): string {
  const bare = name.trim();
  if (bare.length === 0 || /[\u0000-\u001f\u007f;{}]/.test(bare)) return "";
  if (/^(['"]).*\1$/.test(bare)) return bare;
  if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(bare)) return bare;
  return `"${bare.replaceAll('"', "")}"`;
}

export function cssFontFamilies(input: string | null | undefined): string | null {
  if (!input) return null;
  const families = input
    .split(",")
    .map(quoteFontFamilyName)
    .filter((name) => name.length > 0);
  return families.length > 0 ? families.join(", ") : null;
}

const FONT_PROBE_TEXT = "mmmmmmmmMMWli1O0@# fjord";
const PROBE_FONT_SIZE = 16;
let probeCtx: CanvasRenderingContext2D | null | undefined;

function probeWidth(fontList: string, text = FONT_PROBE_TEXT): number | null {
  if (typeof document === "undefined") return null;
  if (probeCtx === undefined) {
    probeCtx = document.createElement("canvas").getContext("2d");
  }
  if (!probeCtx) return null;
  probeCtx.font = `${PROBE_FONT_SIZE}px ${fontList}`;
  return probeCtx.measureText(text).width;
}

export function isFontFamilyAvailable(family: string): boolean {
  const families = cssFontFamilies(family);
  if (families === null) return false;
  if (isBundledFontFamily(family)) return true;
  if (/^(system-ui|sans-serif|serif|monospace|ui-monospace|-apple-system)$/i.test(families)) return true;
  try {
    for (const generic of ["monospace", "serif", "sans-serif"]) {
      const baseline = probeWidth(generic);
      const candidate = probeWidth(`${families}, ${generic}`);
      if (baseline === null || candidate === null) return true;
      if (candidate !== baseline) return true;
    }
    return false;
  } catch {
    return true;
  }
}

const MONO_VARIANTS = ["normal 400", "normal 700"] as const;
const MONO_GLYPHS = ["i", "M", "W", "0", "@", "."] as const;

export function isMonospaceFamily(family: string): boolean {
  const families = cssFontFamilies(family);
  if (families === null) return true;
  if (typeof document === "undefined") return true;
  try {
    if (probeCtx === undefined) {
      probeCtx = document.createElement("canvas").getContext("2d");
    }
    if (!probeCtx) return true;
    for (const variant of MONO_VARIANTS) {
      probeCtx.font = `${variant} 32px ${families}, monospace`;
      const widths = MONO_GLYPHS.map((glyph) => probeCtx!.measureText(glyph).width);
      const ref = widths[0];
      if (!ref || ref <= 0 || widths.some((w) => !Number.isFinite(w) || w <= 0)) return true;
      if (widths.some((w) => Math.abs(w - ref) >= 0.05)) return false;
    }
    return true;
  } catch {
    return true;
  }
}
