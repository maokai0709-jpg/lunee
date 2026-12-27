import { PlusIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import type { Project } from "~/api/types";
import { useT } from "~/i18n";
import { actions } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogDescription, DialogPopup, DialogTitle } from "../ui/overlay";
import { Input, Switch } from "../ui/primitives";

function newId() {
  return `script-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function ProjectScriptsDialog({
  project,
  onOpenChange,
}: {
  project: Pick<Project, "path" | "scripts"> | null;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const [drafts, setDrafts] = useState<Project["scripts"]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (project) setDrafts(project.scripts.map((script) => ({ ...script })));
  }, [project]);

  if (!project) return null;

  const update = (id: string, patch: Partial<Project["scripts"][number]>) => {
    setDrafts((current) => current.map((script) => (script.id === id ? { ...script, ...patch } : script)));
  };

  const save = async () => {
    if (busy) return;
    const partiallyFilled = drafts.some((script) => (!!script.name.trim()) !== (!!script.command.trim()));
    if (partiallyFilled) {
      toast.error(t("project.scriptIncomplete"));
      return;
    }
    const scripts = drafts
      .map((script) => ({
        id: script.id || newId(),
        name: script.name.trim(),
        command: script.command.trim(),
        autoRun: script.autoRun,
      }))
      .filter((script) => script.name && script.command);
    setBusy(true);
    try {
      await actions.setProjectScripts(project.path, scripts);
      toast.success(t("project.scriptsSaved"));
      onOpenChange(false);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !busy && onOpenChange(open)}>
      <DialogPopup className="max-h-[min(90vh,44rem)] max-w-xl overflow-y-auto p-5">
        <DialogTitle>{t("project.scripts")}</DialogTitle>
        <DialogDescription className="mt-1">{t("project.scriptsHint")}</DialogDescription>
        <div className="mt-4 grid gap-2">
          {drafts.map((script) => (
            <div key={script.id} className="grid gap-2 rounded-lg border p-3">
              <div className="flex items-center gap-2">
                <Input
                  aria-label={t("project.scriptName")}
                  placeholder={t("project.scriptName")}
                  value={script.name}
                  disabled={busy}
                  onChange={(event) => update(script.id, { name: event.target.value })}
                />
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={t("common.delete")}
                  title={t("common.delete")}
                  disabled={busy}
                  onClick={() => setDrafts((current) => current.filter((item) => item.id !== script.id))}
                >
                  <Trash2Icon />
                </Button>
              </div>
              <Input
                aria-label={t("project.scriptCommand")}
                placeholder={t("project.scriptCommand")}
                className="font-mono"
                value={script.command}
                disabled={busy}
                onChange={(event) => update(script.id, { command: event.target.value })}
              />
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  checked={script.autoRun}
                  disabled={busy}
                  onCheckedChange={(checked) => update(script.id, { autoRun: checked })}
                />
                <span>{t("project.scriptAutoRun")}</span>
              </label>
            </div>
          ))}
          <div>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || drafts.length >= 20}
              onClick={() => setDrafts((current) => [...current, { id: newId(), name: "", command: "", autoRun: false }])}
            >
              <PlusIcon />
              {t("project.scriptAdd")}
            </Button>
          </div>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <DialogClose render={<Button type="button" variant="ghost" size="sm" disabled={busy} />}>
            {t("common.cancel")}
          </DialogClose>
          <Button size="sm" disabled={busy} onClick={() => void save()}>
            {t("common.save")}
          </Button>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
