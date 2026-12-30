import { FolderOpenIcon, RotateCcwIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { client } from "~/api/client";
import type { StorageKind, StoragePartKind, StorageStatus } from "~/api/types";
import { RpcFailure } from "~/api/protocol";
import { useT } from "~/i18n";
import { canPickSystemFolder, pickSystemFolder } from "~/lib/desktopChrome";
import { formatBytes } from "~/lib/format";
import { actions, useIsLocalDesktop, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { FolderBrowser } from "../FolderBrowser";
import { Button } from "../ui/button";
import { Tip } from "../ui/overlay";
import { Spinner } from "../ui/primitives";
import { SectionTitle, Group, Row, displayPath } from "./settingsParts";

export function StorageSection() {

  const t = useT();
  const local = useIsLocalDesktop();
  const progress = useStore((s) => s.voiceProgress);
  const status = useStore((s) => s.storage);
  const [error, setError] = useState<string | null>(null);
  const [changing, setChanging] = useState<StorageKind | null>(null);
  const [browsing, setBrowsing] = useState<StorageKind | null>(null);
  const [clearing, setClearing] = useState(false);
  const indexError = useStore((s) => s.app?.indexError);

  const refresh = () => {
    setError(null);
    actions.refreshStorage().catch((failure) => setError(errorMessage(failure)));
  };

  const clearDiagnostics = async () => {
    setClearing(true);
    try {
      actions.setStorage(await client().request("storage.clearDiagnostics", {}));
    } catch (failure) {
      toast.error(errorMessage(failure));
    } finally {
      setClearing(false);
    }
  };
  const connection = useStore((s) => s.connection);
  useEffect(() => {
    if (connection === "open") refresh();
  }, [connection]);

  const apply = async (kind: StorageKind, path: string | null) => {
    setChanging(kind);
    try {
      actions.setStorage(await client().request("storage.set", path ? { kind, path } : { kind }));
      if (kind === "voice") void actions.refreshVoice();
    } catch (failure) {
      toast.error(failure instanceof RpcFailure && failure.code === "bad_request" ? t("storage.unusable") : errorMessage(failure));
    } finally {
      setChanging(null);
    }
  };

  const change = async (kind: StorageKind, current: string) => {
    if (!canPickSystemFolder()) {
      setBrowsing(kind);
      return;
    }
    const path = await pickSystemFolder(current);
    if (path) await apply(kind, path);
  };

  if (!status) return error ? (
    <div className="flex items-center justify-between gap-3">
      <p role="alert" className="text-sm text-destructive-foreground">{error}</p>
      <Button size="sm" variant="outline" onClick={refresh}>{t("common.retry")}</Button>
    </div>
  ) : <Spinner className="mx-auto my-10 block text-muted-foreground" />;

  const moving = progress?.stage === "moving" && !progress.done;
  const movedPercent = moving && progress.totalBytes > 0 ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100)) : 0;
  const locked = changing !== null || moving;
  const chosen = (kind: StorageKind, folder: StorageStatus["voice"]) => ({
    busy: changing === kind || (kind === "voice" && moving),
    disabled: locked,
    onChange: () => void change(kind, folder.path),
    onReset: folder.custom ? () => void apply(kind, null) : undefined,
  });
  return (
    <section>
      <SectionTitle title={t("settings.storage")} />
      <Group>
        <StorageRow label={t("storage.quickChats")} note={t("storage.quickChatsHint")} folder={status.quickChats} open={local} {...chosen("quick_chats", status.quickChats)} />
        {status.earlierQuickChats
          .filter((folder) => folder.bytes > 0)
          .map((folder) => (
            <StorageRow key={folder.path} label={t("storage.earlierQuickChats")} folder={folder} open={local} />
          ))}
        <StorageRow label={t("storage.voice")} note={t("storage.voiceHint")} folder={status.voice} open={local} {...chosen("voice", status.voice)} />
        {moving ? (
          <div className="flex flex-col gap-1.5 px-4 py-3">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-primary transition-[width]" style={{ width: `${movedPercent}%` }} />
            </div>
            <div className="flex items-center justify-between text-xs tabular-nums text-muted-foreground">
              <span>{t("voice.moving")}</span>
              <span>{`${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}`}</span>
            </div>
          </div>
        ) : null}
        <StorageRow
          label={t("storage.data")}
          note={
            <span className="mt-1 flex flex-col gap-0.5">
              {status.dataParts.map((part) => (
                <span key={part.kind} className="flex flex-wrap items-baseline gap-x-1.5">
                  <span>
                    {t(STORAGE_PARTS[part.kind])}
                    <span className="tabular-nums"> · {formatBytes(part.bytes)}</span>
                  </span>
                  {part.kind === "diagnostics" ? (
                    <>
                      <span>{t("storage.diagnosticsHint")}</span>
                      <button
                        type="button"
                        className="text-foreground underline-offset-2 hover:underline disabled:opacity-50"
                        disabled={clearing}
                        onClick={() => void clearDiagnostics()}
                      >
                        {t("storage.clear")}
                      </button>
                    </>
                  ) : part.kind === "index" ? (
                    <span>{t("storage.indexHint")}</span>
                  ) : part.kind === "attachments" ? (
                    <span>{t("storage.attachmentsHint")}</span>
                  ) : null}
                </span>
              ))}
            </span>
          }
          folder={status.data}
          open={local}
        />
      </Group>
      {indexError ? (
        <p role="alert" className="mt-3 text-xs text-destructive-foreground [overflow-wrap:anywhere]">
          {t("storage.indexUnavailable")} {indexError}
        </p>
      ) : null}
      <FolderBrowser
        open={browsing !== null}
        onOpenChange={(open) => !open && setBrowsing(null)}
        onChoose={(path) => {
          if (browsing) void apply(browsing, path);
          setBrowsing(null);
        }}
      />
    </section>
  );
}

const STORAGE_PARTS = {
  index: "storage.index",
  diagnostics: "storage.diagnostics",
  attachments: "storage.attachments",
  browser: "storage.browser",
  other: "storage.other",
} as const satisfies Record<StoragePartKind, string>;

function StorageRow({
  label,
  note,
  folder,
  open,
  busy,
  disabled,
  onChange,
  onReset,
}: {
  label: string;
  note?: ReactNode;
  folder: StorageStatus["data"];
  open: boolean;
  busy?: boolean;
  disabled?: boolean;
  onChange?: () => void;
  onReset?: () => void;
}) {
  const t = useT();
  const path = displayPath(folder.path);
  return (
    <Row
      label={label}
      hint={
        <>
          <span className="block [overflow-wrap:anywhere]">
            <span className="font-mono">{path}</span>
            <span className="tabular-nums"> · {formatBytes(folder.bytes)}</span>
          </span>
          {note ? <span className="mt-0.5 block">{note}</span> : null}
        </>
      }
    >
      {open && folder.bytes > 0 ? (
        <Tip label={t("open.folder")}>
          <Button size="icon-sm" variant="ghost-muted" aria-label={t("open.folder")} onClick={() => void actions.openExternal(folder.path, "folder")}>
            <FolderOpenIcon />
          </Button>
        </Tip>
      ) : null}
      {onReset ? (
        <Tip label={t("storage.useDefault")}>
          <Button size="icon-sm" variant="ghost-muted" aria-label={t("storage.useDefault")} disabled={disabled} onClick={onReset}>
            <RotateCcwIcon />
          </Button>
        </Tip>
      ) : null}
      {onChange ? (
        <Button size="sm" variant="outline" disabled={disabled} onClick={onChange}>
          {busy ? <Spinner className="size-3.5" /> : null}
          {t("storage.change")}
        </Button>
      ) : null}
    </Row>
  );
}
