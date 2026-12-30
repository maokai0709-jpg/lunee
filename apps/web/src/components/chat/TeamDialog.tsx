import { useState } from "react";
import type { Team, TeamSetup } from "~/api/types";
import { useT } from "~/i18n";
import { actions } from "~/state/store";
import { errorMessage } from "~/state/toast";
import { AgentIcon } from "../AgentIcon";
import { Button } from "../ui/button";
import { ChevronDownIcon } from "lucide-react";
import {
  Dialog,
  DialogDescription,
  DialogPopup,
  DialogTitle,
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../ui/overlay";
import { finishSetup, TeamEditor, useSetupProblem } from "./TeamEditor";

/** Changes the members of a multi-agent session, turns a single one into it, or dissolves it. */
export function TeamDialog({ threadId, cwd, initial, create, team, onClose }: { threadId: string; cwd: string | null; initial: TeamSetup; create: boolean; team?: Team; onClose: () => void }) {
  const t = useT();
  const [setup, setSetup] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dissolving, setDissolving] = useState(false);
  const [keep, setKeep] = useState(
    () => team?.members.find((member) => member.id === team.current && member.threadId)?.id
      ?? team?.members.find((member) => member.threadId)?.id
      ?? "",
  );
  const problem = useSetupProblem(setup);
  const shownError = error ?? (dissolving ? null : problem);
  const started = team?.members.filter((member) => member.threadId) ?? [];
  const kept = team?.members.find((member) => member.id === keep);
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
  const dissolve = async () => {
    setSaving(true);
    setError(null);
    try {
      await actions.dissolveTeam(threadId, keep);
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
            <DialogTitle>{t(dissolving ? "team.dissolveTitle" : create ? "team.createTitle" : "team.editTitle")}</DialogTitle>
            <DialogDescription>{t(dissolving ? "team.dissolveBody" : create ? "team.createBody" : "team.editBody")}</DialogDescription>
          </div>
          {dissolving ? (
            <div className="flex flex-col gap-1.5">
              <p className="text-sm font-medium">{t("team.dissolveKeep")}</p>
              <Menu>
                <MenuTrigger className="flex items-center gap-1.5 rounded-md border border-input px-2 py-1.5 text-sm hover:bg-accent aria-expanded:bg-accent">
                  {kept ? <AgentIcon agentId={kept.agentId} className="size-4 shrink-0" /> : null}
                  <span className="truncate">{kept?.role}</span>
                  <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
                </MenuTrigger>
                <MenuPopup>
                  <MenuRadioGroup value={keep} onValueChange={setKeep}>
                    {team?.members.map((member) => (
                      <MenuRadioItem
                        key={member.id}
                        value={member.id}
                        disabled={!member.threadId}
                        className="flex items-center gap-1.5 data-highlighted:bg-accent"
                      >
                        <AgentIcon agentId={member.agentId} className="size-4 shrink-0" />
                        <span className="text-sm">{member.role}</span>
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuPopup>
              </Menu>
            </div>
          ) : (
            <TeamEditor setup={setup} onChange={setSetup} cwd={cwd} lockedAgent={create ? 0 : undefined} />
          )}
          {shownError ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              {shownError}
            </p>
          ) : null}
          <div className="flex items-center justify-between gap-2">
            {!dissolving && !create && team ? (
              <Button
                variant="ghost"
                disabled={saving || started.length === 0}
                title={started.length === 0 ? t("team.dissolveNone") : undefined}
                onClick={() => {
                  setError(null);
                  setDissolving(true);
                }}
              >
                {t("team.dissolve")}
              </Button>
            ) : (
              <span />
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                disabled={saving}
                onClick={() => {
                  if (dissolving) {
                    setError(null);
                    setDissolving(false);
                  } else {
                    onClose();
                  }
                }}
              >
                {t("common.cancel")}
              </Button>
              <Button disabled={saving || (dissolving ? !keep : !!problem)} onClick={() => void (dissolving ? dissolve() : save())}>
                {t(dissolving ? "team.dissolveConfirm" : create ? "team.create" : "common.save")}
              </Button>
            </div>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
