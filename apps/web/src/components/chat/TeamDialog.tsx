import { useState } from "react";
import type { TeamSetup } from "~/api/types";
import { useT } from "~/i18n";
import { actions } from "~/state/store";
import { errorMessage } from "~/state/toast";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "../ui/overlay";
import { finishSetup, TeamEditor, useSetupProblem } from "./TeamEditor";

/** Changes the members of a multi-agent session, or turns a single one into it. */
export function TeamDialog({ threadId, cwd, initial, create, onClose }: { threadId: string; cwd: string | null; initial: TeamSetup; create: boolean; onClose: () => void }) {
  const t = useT();
  const [setup, setSetup] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = useSetupProblem(setup);
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const finished = finishSetup(setup, cwd);
      if (create) await actions.createTeam(threadId, finished);
      else await actions.updateTeam(threadId, finished);
      onClose();
    } catch (failure) {
      setError(errorMessage(failure));
      setSaving(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogPopup className="max-w-2xl">
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-5">
          <div className="flex flex-col gap-1.5 pe-8">
            <DialogTitle>{t(create ? "team.createTitle" : "team.editTitle")}</DialogTitle>
            <DialogDescription>{t(create ? "team.createBody" : "team.editBody")}</DialogDescription>
          </div>
          <TeamEditor setup={setup} onChange={setSetup} cwd={cwd} lockedAgent={create ? 0 : undefined} />
          {error ?? problem ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              {error ?? problem}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" disabled={saving} onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button disabled={saving || !!problem} onClick={() => void save()}>
              {t(create ? "team.create" : "common.save")}
            </Button>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
