import { ChevronDownIcon, DownloadIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { VoiceSettings } from "~/api/types";
import { useT } from "~/i18n";
import { actions, useStore } from "~/state/store";
import { formatVoiceSize, voiceModelDescription, voiceModelLabel, voiceProgressLabel } from "../chat/VoiceButton";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/overlay";
import { Badge, Input, Label, Spinner, Switch, Textarea } from "../ui/primitives";
import { Segmented } from "../ui/segmented";
import { SectionTitle, Group, Row, useSettings, SubTitle } from "./settingsParts";

const CLEANUP_MODEL_ID = "cleanup-qwen3-4b";

type CleanupMode = "off" | "clean" | "polish";

type CleanupProvider = "local" | "endpoint";

function VoiceProgressBar({
  stage,
  downloadedBytes,
  totalBytes,
  percent,
}: {
  stage: string | undefined;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-1.5 px-4 py-3">
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div className="h-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
      </div>
      <div className="flex items-center justify-between text-xs tabular-nums text-muted-foreground">
        <span>{voiceProgressLabel(t, stage)}</span>
        <span>{totalBytes ? `${formatVoiceSize(downloadedBytes)} / ${formatVoiceSize(totalBytes)}` : `${percent}%`}</span>
      </div>
    </div>
  );
}

export function VoiceSection() {
  const t = useT();
  const voice = useStore((s) => s.voice);
  const progress = useStore((s) => s.voiceProgress);
  const { settings, update } = useSettings();
  const [pendingModel, setPendingModel] = useState<string | null>(null);
  const editable = !!settings;

  useEffect(() => {
    void actions.refreshVoice();
  }, []);

  const installing = !!voice?.installing || (!!progress && !progress.done);
  const installingCleanup = installing && (pendingModel === CLEANUP_MODEL_ID || progress?.stage === "downloading cleanup");
  const installingAsr = installing && !installingCleanup;
  const percent = progress && progress.totalBytes > 0 ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100)) : 0;

  const saveVoice = async (patch: Partial<VoiceSettings>): Promise<boolean> => {
    const updated = await update({ voice: patch });
    if (!updated) return false;
    await actions.refreshVoice();
    return true;
  };
  const optional = (value: string) => value.trim() || null;

  const models = voice?.models ?? [];
  const busy = installing;

  const cleanupMode: CleanupMode =
    voice?.cleanupMode === "clean" || voice?.cleanupMode === "polish" || voice?.cleanupMode === "off"
      ? voice.cleanupMode
      : settings?.voice.cleanupMode === "clean" || settings?.voice.cleanupMode === "polish" || settings?.voice.cleanupMode === "off"
        ? settings.voice.cleanupMode
        : settings?.voice.cleanupUrl
          ? "clean"
          : "off";
  const cleanupProvider: CleanupProvider =
    voice?.cleanupProvider === "local" || voice?.cleanupProvider === "endpoint"
      ? voice.cleanupProvider
      : settings?.voice.cleanupProvider === "local" || settings?.voice.cleanupProvider === "endpoint"
        ? settings.voice.cleanupProvider
        : settings?.voice.cleanupUrl
          ? "endpoint"
          : "local";

  return (
    <section className="flex flex-col gap-6">
      <div>
        <SectionTitle title={t("settings.voice")} action={voice?.mode === "endpoint" ? <Badge variant="info">{t("voice.endpointActive")}</Badge> : undefined} />
        <SubTitle first>{t("voice.models")}</SubTitle>
        <Group>
          {voice ? (
            <Row
              label={t("voice.acceleration")}
              hint={
                voice.acceleratorWarning ? (
                  <span className="text-warning-foreground">{voice.acceleratorWarning}</span>
                ) : (
                  t("voice.accelerationHint")
                )
              }
            >
              <Badge
                variant={
                  voice.acceleratorWarning
                    ? "warning"
                    : voice.acceleratorVerified && voice.accelerator !== "cpu"
                      ? "success"
                      : voice.accelerator !== "cpu"
                        ? "info"
                        : "secondary"
                }
              >
                {t(voice.acceleratorVerified ? "voice.accelerationActive" : "voice.accelerationDetected", {
                  backend: voice.acceleratorLabel,
                })}
              </Badge>
            </Row>
          ) : null}
          {voice && voice.mode === "local" && voice.installed && !voice.vadInstalled ? (
            <Row
              label={
                <span className="flex flex-wrap items-center gap-2">
                  <span>{t("voice.vadMissing")}</span>
                  <Badge variant="warning">{t("voice.notInstalled")}</Badge>
                </span>
              }
              hint={t("voice.vadMissingHint")}
            >
              <Button
                size="sm"
                variant="outline"
                disabled={busy || voice.supported === false}
                onClick={() => {
                  setPendingModel(voice.activeModelId);
                  void actions.installVoice(voice.activeModelId).finally(() => setPendingModel(null));
                }}
              >
                <DownloadIcon />
                {voice.downloadBytes > 0
                  ? t("voice.installVad", { size: formatVoiceSize(voice.downloadBytes) })
                  : t("voice.download")}
              </Button>
            </Row>
          ) : null}
          {models.length === 0 ? (
            <Row label={<span className="text-muted-foreground">{voice ? voice.modelName : t("common.loading")}</span>} />
          ) : null}
          {models.map((model) => {
            const pending = installingAsr && (pendingModel ?? voice?.activeModelId) === model.id;
            const partial = !model.installed && model.installedBytes > 0;
            const desc = voiceModelDescription(t, model);
            const hint = model.installed
              ? `${desc} · ${t("voice.diskUsage", { size: formatVoiceSize(model.installedBytes) })}`
              : partial
                ? [desc, t("voice.incompleteHint", { size: formatVoiceSize(model.installedBytes) }), model.downloadBytes > 0 ? formatVoiceSize(model.downloadBytes) : ""]
                    .filter(Boolean)
                    .join(" · ")
                : model.downloadBytes > 0
                  ? `${desc} · ${formatVoiceSize(model.downloadBytes)}`
                  : desc;
            return (
              <Row
                key={model.id}
                label={
                  <span className="flex flex-wrap items-center gap-2">
                    <span>{voiceModelLabel(t, model)}</span>
                    {model.installed && model.active ? (
                      <Badge variant="success">{t("voice.active")}</Badge>
                    ) : model.installed ? (
                      <Badge variant="secondary">{t("voice.installed")}</Badge>
                    ) : partial ? (
                      <Badge variant="warning">{t("voice.incomplete")}</Badge>
                    ) : (
                      <Badge variant="outline">{t("voice.notInstalled")}</Badge>
                    )}
                  </span>
                }
                hint={hint}
              >
                {pending ? (
                  <Button size="sm" disabled>
                    <Spinner className="size-3.5" />
                    {percent}%
                  </Button>
                ) : model.installed ? (
                  <>
                    {model.active ? null : (
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => void actions.useVoiceModel(model.id)}>
                        {t("voice.use")}
                      </Button>
                    )}
                    <Button size="sm" variant="destructive-outline" disabled={busy} onClick={() => void actions.uninstallVoice(model.id)}>
                      <Trash2Icon />
                      {t("voice.uninstall")}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant={model.active ? "default" : "outline"}
                      disabled={busy || voice?.supported === false}
                      onClick={() => {
                        setPendingModel(model.id);
                        void actions.installVoice(model.id).finally(() => setPendingModel(null));
                      }}
                    >
                      <DownloadIcon />
                      {t("voice.download")}
                    </Button>
                    {partial ? (
                      <Button size="sm" variant="destructive-outline" disabled={busy} onClick={() => void actions.uninstallVoice(model.id)}>
                        <Trash2Icon />
                        {t("voice.uninstall")}
                      </Button>
                    ) : null}
                  </>
                )}
              </Row>
            );
          })}
          {installingAsr ? (
            <VoiceProgressBar
              stage={progress?.stage}
              downloadedBytes={progress?.downloadedBytes ?? 0}
              totalBytes={progress?.totalBytes ?? 0}
              percent={percent}
            />
          ) : null}
          {voice?.error ? <div className="px-4 py-2.5 text-xs text-destructive-foreground">{voice.error}</div> : null}
        </Group>
      </div>
      <div>
        <SubTitle first>{t("voice.recognition")}</SubTitle>
        <Group>
          {voice?.languageHint ? (
            <Row label={t("voice.language")} labelId="voice-language">
              <VoiceLanguageSelect value={settings?.voice.language ?? null} disabled={!editable} onChange={(language) => void saveVoice({ language })} />
            </Row>
          ) : null}
          <Row label={t("voice.developerTerms")} hint={t("voice.developerTermsHint")}>
            <Switch
              checked={settings?.voice.developerTerms ?? true}
              disabled={!editable}
              aria-label={t("voice.developerTerms")}
              onCheckedChange={(developerTerms) => void saveVoice({ developerTerms })}
            />
          </Row>
          <Row label={t("voice.removeFillers")} hint={t("voice.removeFillersHint")}>
            <Switch
              checked={settings?.voice.removeFillers ?? false}
              disabled={!editable}
              aria-label={t("voice.removeFillers")}
              onCheckedChange={(removeFillers) => void saveVoice({ removeFillers })}
            />
          </Row>
        </Group>
      </div>
      <div>
        <SubTitle first>{t("voice.terms")}</SubTitle>
        <Group>
          <Field hint={t("voice.termsHint")}>
            <CommitText
              multiline
              rows={5}
              label={t("voice.terms")}
              value={(settings?.voice.terms ?? []).join("\n")}
              disabled={!editable}
              placeholder={"Tailscale\n克劳德 = Claude"}
              onCommit={(text) => saveVoice({ terms: text.split("\n").map((line) => line.trim()).filter(Boolean) })}
            />
          </Field>
        </Group>
      </div>
      <div>
        <SubTitle first>{t("voice.cleanup")}</SubTitle>
        <Group>
          <Row label={t("voice.cleanupMode")} hint={t(`voice.cleanupMode.${cleanupMode}.hint`)}>
            <Segmented
              label={t("voice.cleanupMode")}
              value={cleanupMode}
              disabled={!editable}
              options={[
                { value: "off", label: t("voice.cleanupMode.off") },
                { value: "clean", label: t("voice.cleanupMode.clean") },
                { value: "polish", label: t("voice.cleanupMode.polish") },
              ]}
              onChange={(next) => void saveVoice(next === "off" ? { cleanupMode: "off" } : { cleanupMode: next, cleanupProvider })}
            />
          </Row>
          {cleanupMode !== "off" ? (
            <>
              <Row label={t("voice.cleanupProvider")}>
                <Segmented
                  label={t("voice.cleanupProvider")}
                  value={cleanupProvider}
                  disabled={!editable}
                  options={[
                    { value: "local", label: t("voice.cleanupProvider.local") },
                    { value: "endpoint", label: t("voice.cleanupProvider.endpoint") },
                  ]}
                  onChange={(next) => void saveVoice({ cleanupProvider: next })}
                />
              </Row>
              {cleanupProvider === "local" ? (
                <>
                  <Row
                    label={
                      <span className="flex flex-wrap items-center gap-2">
                        <span>{voice?.cleanupModelName ?? "Qwen3-4B Instruct (Q4_K_M)"}</span>
                        {voice?.cleanupInstalled ? (
                          <Badge variant="success">{t("voice.installed")}</Badge>
                        ) : voice && voice.cleanupInstalledBytes > 0 ? (
                          <Badge variant="warning">{t("voice.incomplete")}</Badge>
                        ) : (
                          <Badge variant="outline">{t("voice.notInstalled")}</Badge>
                        )}
                      </span>
                    }
                    hint={
                      voice?.cleanupSupported === false ? (
                        <span className="text-warning-foreground">{t("voice.cleanupLocalUnsupported")}</span>
                      ) : voice?.cleanupInstalled ? (
                        `${t("voice.cleanupLocalDesc")} · ${t("voice.diskUsage", { size: formatVoiceSize(voice.cleanupInstalledBytes) })}`
                      ) : voice && voice.cleanupInstalledBytes > 0 ? (
                        [
                          t("voice.cleanupLocalDesc"),
                          t("voice.incompleteHint", { size: formatVoiceSize(voice.cleanupInstalledBytes) }),
                          voice.cleanupDownloadBytes > 0 ? formatVoiceSize(voice.cleanupDownloadBytes) : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")
                      ) : voice?.cleanupDownloadBytes ? (
                        `${t("voice.cleanupLocalDesc")} · ${formatVoiceSize(voice.cleanupDownloadBytes)}`
                      ) : (
                        t("voice.cleanupLocalDesc")
                      )
                    }
                  >
                    {installingCleanup ? (
                      <Button size="sm" disabled>
                        <Spinner className="size-3.5" />
                        {percent}%
                      </Button>
                    ) : voice?.cleanupInstalled ? (
                      <Button
                        size="sm"
                        variant="destructive-outline"
                        disabled={busy}
                        onClick={() => void actions.uninstallVoice(CLEANUP_MODEL_ID)}
                      >
                        <Trash2Icon />
                        {t("voice.uninstall")}
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          variant="default"
                          disabled={busy || voice?.cleanupSupported === false}
                          onClick={() => {
                            setPendingModel(CLEANUP_MODEL_ID);
                            void actions.installVoice(CLEANUP_MODEL_ID).finally(() => setPendingModel(null));
                          }}
                        >
                          <DownloadIcon />
                          {t("voice.download")}
                        </Button>
                        {voice && voice.cleanupInstalledBytes > 0 ? (
                          <Button
                            size="sm"
                            variant="destructive-outline"
                            disabled={busy}
                            onClick={() => void actions.uninstallVoice(CLEANUP_MODEL_ID)}
                          >
                            <Trash2Icon />
                            {t("voice.uninstall")}
                          </Button>
                        ) : null}
                      </>
                    )}
                  </Row>
                  {installingCleanup ? (
                    <VoiceProgressBar
                      stage={progress?.stage}
                      downloadedBytes={progress?.downloadedBytes ?? 0}
                      totalBytes={progress?.totalBytes ?? 0}
                      percent={percent}
                    />
                  ) : null}
                </>
              ) : (
                <>
                  <Field label={t("voice.cleanupUrl")} hint={t("voice.cleanupUrlHint")}>
                    <CommitText
                      label={t("voice.cleanupUrl")}
                      value={settings?.voice.cleanupUrl ?? ""}
                      disabled={!editable}
                      placeholder="http://127.0.0.1:11434/v1/chat/completions"
                      onCommit={(value) => saveVoice({ cleanupUrl: optional(value) })}
                    />
                  </Field>
                  <Field label={t("voice.modelName")}>
                    <CommitText
                      label={t("voice.modelName")}
                      value={settings?.voice.cleanupModel ?? ""}
                      disabled={!editable}
                      placeholder="qwen3:4b"
                      onCommit={(value) => saveVoice({ cleanupModel: optional(value) })}
                    />
                  </Field>
                </>
              )}
              <Field label={t("voice.cleanupInstructions")}>
                <CommitText
                  multiline
                  rows={2}
                  label={t("voice.cleanupInstructions")}
                  prose
                  value={settings?.voice.cleanupInstructions ?? ""}
                  disabled={!editable}
                  placeholder={t("voice.cleanupInstructionsPlaceholder")}
                  onCommit={(value) => saveVoice({ cleanupInstructions: optional(value) })}
                />
              </Field>
            </>
          ) : null}
        </Group>
      </div>
      <div>
        <SubTitle first>{t("voice.endpointSection")}</SubTitle>
        <Group>
          <Field label={t("voice.endpointUrl")} hint={t("voice.endpointUrlHint")}>
            <CommitText
              label={t("voice.endpointUrl")}
              value={settings?.voice.endpointUrl ?? ""}
              disabled={!editable}
              placeholder="http://127.0.0.1:8080/v1/audio/transcriptions"
              onCommit={(value) => saveVoice({ endpointUrl: optional(value) })}
            />
          </Field>
          <Field label={t("voice.modelName")}>
            <CommitText
              label={t("voice.modelName")}
              value={settings?.voice.endpointModel ?? ""}
              disabled={!editable}
              placeholder="whisper-1"
              onCommit={(value) => saveVoice({ endpointModel: optional(value) })}
            />
          </Field>
        </Group>
      </div>
    </section>
  );
}

const VOICE_LANGUAGES = ["zh", "en", "ja", "ko", "yue"] as const;

const VOICE_LANGUAGE_NAMES: Record<(typeof VOICE_LANGUAGES)[number], string> = {
  zh: "中文",
  en: "English",
  ja: "日本語",
  ko: "한국어",
  yue: "粵語",
};

function VoiceLanguageSelect({ value, disabled, onChange }: { value: string | null; disabled: boolean; onChange: (value: string | null) => void }) {
  const t = useT();
  const current = (VOICE_LANGUAGES as readonly string[]).includes(value ?? "") ? (value as (typeof VOICE_LANGUAGES)[number]) : null;
  return (
    <Menu>
      <MenuTrigger disabled={disabled} aria-labelledby="voice-language" render={<Button size="sm" variant="outline" className="min-w-32 justify-between" />}>
        <span className="truncate">{current ? VOICE_LANGUAGE_NAMES[current] : t("voice.languageAuto")}</span>
        <ChevronDownIcon className="size-3.5 opacity-70" />
      </MenuTrigger>
      <MenuPopup align="end" className="w-40">
        <MenuRadioGroup value={current ?? "auto"} onValueChange={(next: string) => onChange(next === "auto" ? null : next)}>
          <MenuRadioItem value="auto">{t("voice.languageAuto")}</MenuRadioItem>
          {VOICE_LANGUAGES.map((id) => (
            <MenuRadioItem key={id} value={id}>
              {VOICE_LANGUAGE_NAMES[id]}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function Field({ label, hint, children }: { label?: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 px-4 py-3">
      {label ? <Label>{label}</Label> : null}
      {children}
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

/** A text setting that saves when it loses focus and reverts to the last saved value if rejected. */
function CommitText({
  label,
  value,
  disabled,
  placeholder,
  multiline,
  prose,
  rows,
  onCommit,
}: {
  label: string;
  value: string;
  disabled: boolean;
  placeholder: string;
  multiline?: boolean;
  prose?: boolean;
  rows?: number;
  onCommit: (value: string) => Promise<boolean> | boolean | void;
}) {
  const [draft, setDraft] = useState(value);
  const focusedRef = useRef(false);
  const draftRef = useRef(value);
  const latestValueRef = useRef(value);
  latestValueRef.current = value;

  useEffect(() => {
    if (!focusedRef.current) {
      draftRef.current = value;
      setDraft(value);
    }
  }, [value]);

  const commit = () => {
    focusedRef.current = false;
    const submitted = draftRef.current;
    if (submitted === latestValueRef.current) return;
    void Promise.resolve(onCommit(submitted)).then((saved) => {
      if (saved === false && !focusedRef.current && draftRef.current === submitted) {
        draftRef.current = latestValueRef.current;
        setDraft(latestValueRef.current);
      }
    });
  };
  const shared = {
    value: draft,
    disabled,
    placeholder,
    "aria-label": label,
    onFocus: () => {
      focusedRef.current = true;
    },
    onBlur: commit,
    className: prose ? undefined : "font-mono text-xs sm:text-xs",
  };
  const updateDraft = (next: string) => {
    draftRef.current = next;
    setDraft(next);
  };
  return multiline ? (
    <Textarea {...shared} rows={rows} onChange={(event) => updateDraft(event.target.value)} />
  ) : (
    <Input {...shared} onChange={(event) => updateDraft(event.target.value)} onKeyDown={(event) => event.key === "Enter" && !event.nativeEvent.isComposing && event.currentTarget.blur()} />
  );
}
