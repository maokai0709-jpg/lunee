import { DownloadIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useT } from "~/i18n";
import { actions, useStore } from "~/state/store";
import { LuneeMark } from "../LuneeMark";
import { Markdown } from "../chat/Markdown";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "../ui/overlay";
import { Badge, Spinner } from "../ui/primitives";
import { SectionTitle, Group, Row, SubTitle } from "./settingsParts";

export function AboutSection() {
  const t = useT();
  const app = useStore((s) => s.app);
  const updateCheck = useStore((s) => s.updateCheck);
  const updateChecking = useStore((s) => s.updateChecking);
  const updateInstalling = useStore((s) => s.updateInstalling);
  const updateConfirm = useStore((s) => s.updateConfirm);
  const updateProgress = useStore((s) => s.updateProgress);
  const remoteClient = app?.remoteClient ?? false;

  const progressPercent =
    updateProgress?.totalBytes && updateProgress.totalBytes > 0
      ? Math.min(100, Math.round((updateProgress.downloadedBytes / updateProgress.totalBytes) * 100))
      : 0;

  const statusText = updateProgress?.error
    ? updateProgress.error
    : updateInstalling || (updateProgress && !updateProgress.done)
      ? updateProgress?.stage === "installing"
        ? t("update.installing")
        : t("update.downloading", { percent: progressPercent })
      : updateProgress?.stage === "restarting"
        ? t("update.restarting")
        : updateCheck?.available && updateCheck.latestVersion
          ? t("update.available", { version: updateCheck.latestVersion })
          : updateCheck
            ? t("update.upToDate")
            : t("update.notChecked");

  return (
    <section>
      <SectionTitle title={t("settings.about")} />
      <div className="mb-5 flex flex-col items-center rounded-2xl border border-white/60 bg-popover/78 px-6 py-7 text-center shadow-[inset_0_1px_0_rgb(255_255_255/70%),0_8px_24px_-10px_rgb(22_30_58/14%)] backdrop-blur-md dark:border-white/[0.1] dark:bg-card/72 dark:shadow-[inset_0_1px_0_rgb(255_255_255/8%),0_10px_28px_-12px_rgb(0_0_0/56%)]">
        <div className="mb-3 flex size-14 items-center justify-center rounded-2xl bg-primary/14 text-primary shadow-[inset_0_1px_0_rgb(255_255_255/30%)] ring-1 ring-primary/20">
          <LuneeMark className="size-8" />
        </div>
        <h3 className="text-lg font-semibold tracking-tight text-foreground">{t("app.name")}</h3>
        <div className="mt-1 flex items-center gap-2">
          <Badge variant="outline" className="font-mono text-xs tabular-nums">
            v{app?.version}
          </Badge>
          {updateCheck?.available ? (
            <Badge variant="info">{t("update.available", { version: updateCheck.latestVersion ?? "" })}</Badge>
          ) : null}
        </div>
        <p className="mt-2 max-w-sm text-xs text-muted-foreground">{statusText}</p>
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          <Button
            size="sm"
            variant="outline"
            className="rounded-full px-4"
            disabled={updateChecking || updateInstalling}
            onClick={() => void actions.checkUpdate(false)}
          >
            {updateChecking ? <Spinner className="size-3.5" /> : <RefreshCwIcon className="size-3.5" />}
            {updateChecking ? t("update.checking") : t("update.check")}
          </Button>
          {updateCheck?.available && !remoteClient ? (
            <Button
              size="sm"
              className="rounded-full px-4"
              disabled={updateInstalling}
              onClick={() => void actions.installUpdate()}
            >
              {updateInstalling ? <Spinner className="size-3.5" /> : <DownloadIcon className="size-3.5" />}
              {updateCheck.canAutoInstall ? t("update.installRestart") : t("update.downloadPage")}
            </Button>
          ) : null}
        </div>
        {updateProgress && !updateProgress.done && updateProgress.stage === "downloading" ? (
          <div className="mt-4 h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-foreground/[0.08] dark:bg-white/[0.1]">
            <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${progressPercent}%` }} />
          </div>
        ) : null}
      </div>
      {updateCheck?.available && (updateCheck.notes || updateCheck.releaseUrl) ? (
        <Group className="mb-5">
          <div className="px-4 py-3">
            <div className="flex items-baseline justify-between gap-3">
              <div className="text-sm font-medium text-foreground">
                {t("update.whatsNew", { version: `v${updateCheck.latestVersion ?? ""}` })}
              </div>
              {updateCheck.releaseUrl ? (
                <a
                  href={updateCheck.releaseUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex shrink-0 items-center gap-1 text-xs text-info-foreground underline-offset-2 hover:underline"
                >
                  {t("update.viewRelease")}
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </a>
              ) : null}
            </div>
            {updateCheck.notes ? (
              <div className="mt-2 max-h-72 overflow-y-auto pe-1">
                <Markdown text={updateCheck.notes} fileRefs={false} className="text-sm leading-relaxed text-foreground/90" />
              </div>
            ) : null}
          </div>
        </Group>
      ) : null}
      <SubTitle first>{t("settings.systemInfo")}</SubTitle>
      <Group>
        <Row label={t("settings.host")}>
          <span className="font-mono text-xs text-muted-foreground">
            {app?.hostname} · {app?.platform}
          </span>
        </Row>
        <Row label={t("settings.protocol")}>
          <span className="font-mono text-xs text-muted-foreground">v{app?.protocolVersion}</span>
        </Row>
      </Group>
      {updateConfirm ? (
        <Dialog open onOpenChange={(open) => !open && actions.dismissUpdateConfirm()}>
          <DialogPopup className="max-w-md">
            <div className="flex flex-col gap-4 p-5">
              <div className="flex flex-col gap-1.5 pe-8">
                <DialogTitle>{t("update.activeWorkTitle")}</DialogTitle>
                <DialogDescription>{t("update.activeWorkBody")}</DialogDescription>
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => actions.dismissUpdateConfirm()}>
                  {t("common.cancel")}
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    actions.dismissUpdateConfirm();
                    void actions.installUpdate(true);
                  }}
                >
                  {t("update.activeWorkConfirm")}
                </Button>
              </div>
            </div>
          </DialogPopup>
        </Dialog>
      ) : null}
    </section>
  );
}
