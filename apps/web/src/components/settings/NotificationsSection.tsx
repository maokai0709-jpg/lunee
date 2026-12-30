import { BellIcon, ChevronDownIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { client } from "~/api/client";
import type { BadgeClearMode, BadgeScope, NotificationMode, NotificationSettings, NotificationSound } from "~/api/types";
import type { PushStatus } from "~/api/bindings/PushStatus";
import { useLang, useT } from "~/i18n";
import { disablePush, enablePush, pushBlocker } from "~/lib/push";
import { hasPopup, hasSound, NOTIFICATION_SOUNDS, playNotificationChime, resolvedNotificationSettings, unlockNotificationAudio } from "~/lib/notifications";
import { useCanManageHost, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/overlay";
import { Switch } from "../ui/primitives";
import { Segmented } from "../ui/segmented";
import { SectionTitle, Group, Row, useSettings, SubTitle } from "./settingsParts";

const PUSH_BLOCKER_HINTS = {
  "needs-https": "settings.pushNeedsHttps",
  "install-first": "settings.pushInstallFirst",
  unsupported: "settings.pushUnsupported",
  blocked: "settings.pushBlocked",
} as const;

/** The one notification choice a paired device makes for itself: push to this browser. */
function DevicePush() {
  const t = useT();
  const lang = useLang();
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    client()
      .request("push.status", {})
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);
  const blocker = pushBlocker(status);
  const subscribed = !!status?.subscribed;
  const toggle = async (on: boolean) => {
    if (!status) return;
    setBusy(true);
    try {
      setStatus(on ? await enablePush(status, lang) : await disablePush());
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Group>
      <Row label={t("settings.pushDevice")} hint={t(blocker && !subscribed ? PUSH_BLOCKER_HINTS[blocker] : "settings.pushHint")}>
        <Switch
          checked={subscribed}
          disabled={busy || !status || (!!blocker && !subscribed)}
          aria-label={t("settings.pushDevice")}
          onCheckedChange={(on) => void toggle(on)}
        />
      </Row>
    </Group>
  );
}

export function NotificationsSection() {
  const t = useT();
  const { settings, update } = useSettings();
  const remoteClient = useStore((s) => s.app?.remoteClient ?? false);
  const notif = resolvedNotificationSettings(settings);
  const canManage = useCanManageHost();
  const disabled = !canManage || !settings;
  const alertsOff = notif.mode === "off";
  const modes: NotificationMode[] = ["off", "notifications", "sound", "notifications_and_sound"];
  const modeLabel = (mode: NotificationMode) => t(`settings.notificationsMode.${mode}`);
  const soundLabel = (sound: NotificationSound) => t(`settings.notificationsSound.${sound}`);
  const patchNotif = (patch: Partial<NotificationSettings>) => void update({ notifications: patch });
  const playSample = async (sound: NotificationSound) => {
    const result = await playNotificationChime("complete", sound);
    if (result === "failed") toast.error(t("settings.notificationsTestSoundFailed"));
    return result;
  };
  const testAlert = () => {
    if (alertsOff) {
      toast.info(t("settings.notificationsTestOff"));
      return;
    }
    if (hasSound(notif.mode)) {
      void playSample(notif.sound).then((result) => {
        if (result === "scheduled" && notif.mode === "sound") toast.success(t("settings.notificationsTestSound"));
      });
    }
    if (hasPopup(notif.mode)) {
      if (!remoteClient) {
        void client()
          .request("app.notify", {
            title: t("app.name"),
            body: t("settings.notificationsTestBody"),
          })
          .catch((error) => toast.error(errorMessage(error)));
      } else {
        toast.info(t("settings.notificationsTestHost"));
      }
    }
  };
  return (
    <section>
      <SectionTitle
        title={t("settings.notifications")}
        action={
          <Button size="sm" variant="outline" onClick={testAlert}>
            <BellIcon />
            {t("settings.notificationsTest")}
          </Button>
        }
      />
      {remoteClient ? (
        <>
          <DevicePush />
          {!canManage ? <p className="mt-4 mb-2 text-xs text-muted-foreground">{t("settings.hostOnly")}</p> : null}
        </>
      ) : null}
      <Group className={remoteClient && canManage ? "mt-4" : undefined}>
        <Row label={t("settings.notificationsMode")} hint={t("settings.notificationsHint")}>
          <Menu>
            <MenuTrigger disabled={disabled} render={<Button size="sm" variant="outline" className="min-w-40 justify-between" />}>
              <span className="truncate">{modeLabel(notif.mode)}</span>
              <ChevronDownIcon className="size-3.5 opacity-70" />
            </MenuTrigger>
            <MenuPopup align="end" className="w-48">
              <MenuRadioGroup
                value={notif.mode}
                onValueChange={(next) => {
                  const mode = next as NotificationMode;
                  if (hasSound(mode)) unlockNotificationAudio();
                  patchNotif({ mode });
                }}
              >
                {modes.map((mode) => (
                  <MenuRadioItem key={mode} value={mode}>
                    {modeLabel(mode)}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        </Row>
        {hasSound(notif.mode) ? (
          <Row label={t("settings.notificationsSound")}>
            <Menu>
              <MenuTrigger disabled={disabled} render={<Button size="sm" variant="outline" className="min-w-40 justify-between" />}>
                <span className="truncate">{soundLabel(notif.sound)}</span>
                <ChevronDownIcon className="size-3.5 opacity-70" />
              </MenuTrigger>
              <MenuPopup align="end" className="w-48">
                <MenuRadioGroup
                  value={notif.sound}
                  onValueChange={(next) => {
                    const sound = next as NotificationSound;
                    void playSample(sound);
                    patchNotif({ sound });
                  }}
                >
                  {NOTIFICATION_SOUNDS.map((sound) => (
                    <MenuRadioItem key={sound} value={sound} closeOnClick={false}>
                      {soundLabel(sound)}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
          </Row>
        ) : null}
        {!alertsOff ? (
          <Row label={t("settings.notificationsBackgroundOnly")} hint={t("settings.notificationsBackgroundOnlyHint")}>
            <Switch
              checked={notif.backgroundOnly}
              disabled={disabled}
              aria-label={t("settings.notificationsBackgroundOnly")}
              onCheckedChange={(backgroundOnly) => patchNotif({ backgroundOnly })}
            />
          </Row>
        ) : null}
      </Group>
      {!alertsOff ? (
        <>
          <SubTitle>{t("settings.notificationsEvents")}</SubTitle>
          <Group>
            <Row label={t("settings.notificationsOnComplete")}>
              <Switch
                checked={notif.onComplete}
                disabled={disabled}
                aria-label={t("settings.notificationsOnComplete")}
                onCheckedChange={(onComplete) => patchNotif({ onComplete })}
              />
            </Row>
            <Row label={t("settings.notificationsOnInput")}>
              <Switch
                checked={notif.onInput}
                disabled={disabled}
                aria-label={t("settings.notificationsOnInput")}
                onCheckedChange={(onInput) => patchNotif({ onInput })}
              />
            </Row>
            <Row label={t("settings.notificationsOnError")}>
              <Switch
                checked={notif.onError}
                disabled={disabled}
                aria-label={t("settings.notificationsOnError")}
                onCheckedChange={(onError) => patchNotif({ onError })}
              />
            </Row>
            <Row label={t("settings.notificationsHidePreview")} hint={t("settings.notificationsHidePreviewHint")}>
              <Switch
                checked={notif.hidePreview}
                disabled={disabled}
                aria-label={t("settings.notificationsHidePreview")}
                onCheckedChange={(hidePreview) => patchNotif({ hidePreview })}
              />
            </Row>
          </Group>
        </>
      ) : null}
      <SubTitle>{t("settings.notificationsBadgeGroup")}</SubTitle>
      <Group>
        <Row label={t("settings.notificationsBadge")} hint={t("settings.notificationsBadgeHint")}>
          <Switch
            checked={notif.badgeEnabled}
            disabled={disabled}
            aria-label={t("settings.notificationsBadge")}
            onCheckedChange={(badgeEnabled) => patchNotif({ badgeEnabled })}
          />
        </Row>
        {notif.badgeEnabled ? (
          <>
            <Row label={t("settings.notificationsBadgeScope")}>
              <Segmented<BadgeScope>
                value={notif.badgeScope}
                disabled={disabled}
                onChange={(badgeScope) => patchNotif({ badgeScope })}
                options={[
                  { value: "attention", label: t("settings.notificationsBadgeScope.attention") },
                  { value: "needs_input", label: t("settings.notificationsBadgeScope.needs_input") },
                ]}
              />
            </Row>
            <Row label={t("settings.notificationsBadgeClear")}>
              <Segmented<BadgeClearMode>
                value={notif.badgeClear}
                disabled={disabled}
                onChange={(badgeClear) => patchNotif({ badgeClear })}
                options={[
                  { value: "on_thread_open", label: t("settings.notificationsBadgeClear.on_thread_open") },
                  { value: "on_window_focus", label: t("settings.notificationsBadgeClear.on_window_focus") },
                ]}
              />
            </Row>
          </>
        ) : null}
      </Group>
    </section>
  );
}
