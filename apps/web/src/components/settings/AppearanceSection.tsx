import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useT } from "~/i18n";
import {
  type ChatWidth,
  type FontScale,
  type GlassStrength,
  type ThemePref,
  fontScaleForSize,
  MAX_CHAT_FONT_SIZE,
  MIN_CHAT_FONT_SIZE,
  setChatFontSize,
  setChatWidth,
  setCodeWrap,
  setFontMono,
  setFontSans,
  setFontScale,
  setGlassStrength,
  setPaperGrain,
  setTheme,
  usePrefs,
} from "~/state/prefs";
import { ThemeGallery } from "./ThemeStudio";
import { FontPicker } from "./FontPicker";
import { Input, Switch } from "../ui/primitives";
import { Segmented } from "../ui/segmented";
import { SectionTitle, Group, Row, SubTitle } from "./settingsParts";

function FontFamilyRow({
  label,
  hint,
  value,
  requireMonospace,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  requireMonospace?: boolean;
  onChange: (next: string) => void;
}) {
  const t = useT();
  const labelId = useId();
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    setInvalid(false);
  }, [value]);

  return (
    <Row
      label={label}
      labelId={labelId}
      hint={invalid ? <span className="text-warning-foreground">{t(requireMonospace ? "settings.fontInvalidMono" : "settings.fontInvalid")}</span> : hint}
    >
      <FontPicker
        labelId={labelId}
        value={value}
        defaultLabel={t("settings.fontScale.default")}
        requireMonospace={requireMonospace}
        onChange={onChange}
        onInvalidChange={setInvalid}
      />
    </Row>
  );
}

export function AppearanceSection() {
  const t = useT();
  const theme = usePrefs((s) => s.theme);
  const chatFontSize = usePrefs((s) => s.chatFontSize);
  const activeScale = fontScaleForSize(chatFontSize);
  const [sizeDraft, setSizeDraft] = useState<string | null>(null);
  const fontSans = usePrefs((s) => s.fontSans);
  const fontMono = usePrefs((s) => s.fontMono);
  const codeWrap = usePrefs((s) => s.codeWrap);
  const chatWidth = usePrefs((s) => s.chatWidth);
  const paperGrain = usePrefs((s) => s.paperGrain);
  const glassStrength = usePrefs((s) => s.glassStrength);

  const parseFontSizeDraft = (raw: string): number | null => {
    const ascii = raw
      .trim()
      .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/[，．,]/g, ".");
    if (!/^\d+(?:\.\d+)?$/.test(ascii)) return null;
    const parsed = Number(ascii);
    return Number.isFinite(parsed) ? parsed : null;
  };

  const commitFontSize = (raw: string) => {
    const parsed = parseFontSizeDraft(raw);
    if (parsed !== null) setChatFontSize(parsed);
    setSizeDraft(null);
  };

  return (
    <section>
      <SectionTitle title={t("settings.appearance")} />
      <Group>
        <Row label={t("settings.theme")}>
          <Segmented<ThemePref>
            value={theme}
            onChange={setTheme}
            options={[
              { value: "light", label: t("settings.themeLight"), icon: SunIcon },
              { value: "dark", label: t("settings.themeDark"), icon: MoonIcon },
              { value: "system", label: t("settings.themeSystem"), icon: MonitorIcon },
            ]}
          />
        </Row>
      </Group>
      <ThemeGallery />
      <SubTitle>{t("settings.surfaceStyle")}</SubTitle>
      <Group>
        <Row label={t("settings.glassStrength")} hint={t("settings.glassStrengthHint")}>
          <Segmented<GlassStrength>
            value={glassStrength}
            onChange={setGlassStrength}
            options={[
              { value: "clear", label: t("settings.glassStrength.clear") },
              { value: "balanced", label: t("settings.glassStrength.balanced") },
              { value: "solid", label: t("settings.glassStrength.solid") },
            ]}
          />
        </Row>
        <Row label={t("settings.paperGrain")} hint={t("settings.paperGrainHint")}>
          <Switch checked={paperGrain} aria-label={t("settings.paperGrain")} onCheckedChange={setPaperGrain} />
        </Row>
      </Group>
      <SubTitle>{t("settings.readingLayout")}</SubTitle>
      <Group>
        <Row label={t("settings.fontScale")}>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Segmented<FontScale>
              value={(activeScale ?? "") as FontScale}
              onChange={(scale) => {
                setSizeDraft(null);
                setFontScale(scale);
              }}
              options={[
                { value: "compact", label: t("settings.fontScale.compact") },
                { value: "default", label: t("settings.fontScale.default") },
                { value: "large", label: t("settings.fontScale.large") },
                { value: "xlarge", label: t("settings.fontScale.xlarge") },
              ]}
            />
            <div className="flex items-center gap-1.5">
              <Input
                type="text"
                inputMode="decimal"
                value={sizeDraft ?? String(chatFontSize)}
                aria-label={`${t("settings.fontScale")} (${MIN_CHAT_FONT_SIZE}–${MAX_CHAT_FONT_SIZE} px)`}
                onChange={(event) => setSizeDraft(event.currentTarget.value)}
                onBlur={(event) => commitFontSize(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.currentTarget.blur();
                  } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                    event.preventDefault();
                    const parsed = sizeDraft !== null ? parseFontSizeDraft(sizeDraft) : null;
                    const start = parsed ?? chatFontSize;
                    const delta = event.key === "ArrowUp" ? 0.5 : -0.5;
                    setSizeDraft(null);
                    setChatFontSize(start + delta);
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setSizeDraft(null);
                  }
                }}
                className="h-8 w-16 px-2 text-center text-xs tabular-nums"
              />
              <span className="text-xs text-muted-foreground">px</span>
            </div>
          </div>
        </Row>
        <Row label={t("settings.chatWidth")}>
          <Segmented<ChatWidth>
            value={chatWidth}
            onChange={setChatWidth}
            options={[
              { value: "standard", label: t("settings.chatWidth.standard") },
              { value: "wide", label: t("settings.chatWidth.wide") },
              { value: "full", label: t("settings.chatWidth.full") },
            ]}
          />
        </Row>
      </Group>
      <SubTitle>{t("settings.typographyCode")}</SubTitle>
      <Group>
        <FontFamilyRow
          label={t("settings.interfaceFont")}
          hint={t("settings.interfaceFontHint")}
          value={fontSans}
          onChange={setFontSans}
        />
        <FontFamilyRow
          label={t("settings.codeFont")}
          hint={t("settings.codeFontHint")}
          value={fontMono}
          requireMonospace
          onChange={setFontMono}
        />
        <Row label={t("settings.codeWrap")} hint={t("settings.codeWrapHint")}>
          <Switch checked={codeWrap} aria-label={t("settings.codeWrap")} onCheckedChange={setCodeWrap} />
        </Row>
        <div className="px-4 py-3.5">
          <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground/75">
            {t("settings.typographyPreview")}
          </div>
          <div className="chat-prose rounded-xl border border-foreground/[0.07] bg-background/45 px-3.5 py-2.5 dark:border-white/[0.08] dark:bg-black/20">
            <p className="m-0 leading-relaxed text-foreground">
              {t("settings.typographyPreviewBody")}{" "}
              <code className="rounded-md border border-primary/25 bg-primary/12 px-1.5 py-0.5 font-mono text-[0.82em] text-primary">
                lunee serve
              </code>
            </p>
            <div className="mt-1.5 font-mono text-xs text-muted-foreground">
              const theme = &quot;Still Glass&quot;; // 1234567890
            </div>
          </div>
        </div>
      </Group>
    </section>
  );
}
