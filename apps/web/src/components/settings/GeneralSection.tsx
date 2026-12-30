import { ChevronDownIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { htmlLangTag, LOCALE_LABELS, LOCALES, useT } from "~/i18n";
import { getLaunchAtLogin, setLaunchAtLogin, useDesktopChrome } from "~/lib/desktopChrome";
import { type LanguagePref, setLanguage, usePrefs } from "~/state/prefs";
import { useCanManageHost, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/overlay";
import { Input, Switch } from "../ui/primitives";
import { SectionTitle, Group, Row, useSettings, SubTitle } from "./settingsParts";

function CloseToTraySetting() {
  const t = useT();
  const { settings, update } = useSettings();
  const [saving, setSaving] = useState(false);
  const label = t("settings.keepRunning");
  return (
    <Row label={label} hint={t("settings.keepRunningHint")}>
      <Switch
        aria-label={label}
        checked={settings?.closeToTray ?? false}
        disabled={!settings || saving}
        onCheckedChange={(closeToTray) => {
          setSaving(true);
          void update({ closeToTray }).finally(() => setSaving(false));
        }}
      />
    </Row>
  );
}

/** The system's login items are the only record; Lunee keeps no copy of this choice. */
function LaunchAtLoginSetting() {
  const t = useT();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    void getLaunchAtLogin().then(setEnabled);
  }, []);
  if (enabled === null) return null;
  const label = t("settings.launchAtLogin");
  return (
    <Row label={label} hint={t("settings.launchAtLoginHint")}>
      <Switch
        aria-label={label}
        checked={enabled}
        disabled={saving}
        onCheckedChange={(next) => {
          setSaving(true);
          setLaunchAtLogin(next)
            .then(setEnabled)
            .catch((error) => toast.error(errorMessage(error)))
            .finally(() => setSaving(false));
        }}
      />
    </Row>
  );
}

const EDITORS = ["auto", "cursor", "code", "zed", "system"] as const;

function EditorSelect({ value, disabled, onChange }: { value: string | null; disabled: boolean; onChange: (value: string | null) => void }) {
  const t = useT();
  const current = value ?? "auto";
  const known = (EDITORS as readonly string[]).includes(current);
  const label = (id: string) => t(`settings.editor.${id as (typeof EDITORS)[number]}`);
  return (
    <Menu>
      <MenuTrigger disabled={disabled} render={<Button size="sm" variant="outline" className="min-w-32 justify-between" />}>
        <span className="truncate">{known ? label(current) : current}</span>
        <ChevronDownIcon className="size-3.5 opacity-70" />
      </MenuTrigger>
      <MenuPopup align="end" className="w-44">
        <MenuRadioGroup value={current} onValueChange={(next: string) => onChange(next === "auto" ? null : next)}>
          {EDITORS.map((id) => (
            <MenuRadioItem key={id} value={id}>
              {label(id)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function LanguageSelect({ value, labelledBy, onChange }: { value: LanguagePref; labelledBy: string; onChange: (value: LanguagePref) => void }) {
  const t = useT();
  const valueId = useId();
  const currentLabel = value === "system" ? t("settings.languageSystem") : LOCALE_LABELS[value];
  return (
    <Menu>
      <MenuTrigger aria-labelledby={`${labelledBy} ${valueId}`} render={<Button size="sm" variant="outline" className="min-w-36 justify-between" />}>
        <span id={valueId} lang={value === "system" ? undefined : htmlLangTag(value)} className="truncate">
          {currentLabel}
        </span>
        <ChevronDownIcon className="size-3.5 opacity-70" />
      </MenuTrigger>
      <MenuPopup align="end" className="w-44">
        <MenuRadioGroup value={value} onValueChange={(next: string) => onChange(next as LanguagePref)}>
          <MenuRadioItem value="system">{t("settings.languageSystem")}</MenuRadioItem>
          {LOCALES.map((code) => (
            <MenuRadioItem key={code} value={code} lang={htmlLangTag(code)}>
              {LOCALE_LABELS[code]}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

export function GeneralSection() {
  const t = useT();
  const languageLabelId = useId();
  const language = usePrefs((s) => s.language);
  const { settings, update } = useSettings();
  const remoteClient = useStore((s) => s.app?.remoteClient ?? false);
  const { embeddedCore } = useDesktopChrome();
  const canManage = useCanManageHost();
  const [idle, setIdle] = useState<string>("");
  const savedIdle = settings?.idleReleaseMinutes;
  useEffect(() => {
    if (savedIdle !== undefined) setIdle(String(savedIdle));
  }, [savedIdle]);
  return (
    <section>
      <SectionTitle title={t("settings.general")} />
      <Group>
        <Row label={t("settings.language")} labelId={languageLabelId}>
          <LanguageSelect value={language} labelledBy={languageLabelId} onChange={setLanguage} />
        </Row>
      </Group>
      {!canManage ? <p className="mt-4 mb-2 text-xs text-muted-foreground">{t("settings.hostOnly")}</p> : null}
      <Group className={canManage ? "mt-4" : undefined}>
        <Row label={t("settings.externalEditor")} hint={t("settings.externalEditorHint")}>
          <EditorSelect value={settings?.externalEditor ?? null} disabled={!settings} onChange={(externalEditor) => void update({ externalEditor })} />
        </Row>
        <Row label={t("settings.idleRelease")} hint={t("settings.idleReleaseHint")}>
          <Input
            type="number"
            min={0}
            disabled={!canManage || !settings}
            value={idle}
            aria-label={t("settings.idleRelease")}
            onChange={(event) => setIdle(event.target.value)}
            onBlur={() => {
              const minutes = Math.max(0, Math.round(Number(idle) || 0));
              if (settings && minutes !== settings.idleReleaseMinutes) void update({ idleReleaseMinutes: minutes });
              else if (settings) setIdle(String(settings.idleReleaseMinutes));
            }}
            className="w-20 text-right tabular-nums"
          />
        </Row>
      </Group>
      {embeddedCore && !remoteClient ? (
        <>
          <SubTitle>{t("settings.background")}</SubTitle>
          <Group>
            <LaunchAtLoginSetting />
            <CloseToTraySetting />
          </Group>
        </>
      ) : null}
    </section>
  );
}
