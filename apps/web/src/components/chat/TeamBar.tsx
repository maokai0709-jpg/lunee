import { CheckIcon, SettingsIcon } from "lucide-react";
import { useState } from "react";
import type { Team, TeamWait, ThreadSummary } from "~/api/types";
import { useT } from "~/i18n";
import type { MessageKey } from "~/i18n/en";
import { handoffCount, MAX_HANDOFFS, setupOf } from "~/lib/team";
import { cn } from "~/lib/utils";
import { actions } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { AgentIcon } from "../AgentIcon";
import { Button } from "../ui/button";
import { Tip } from "../ui/overlay";
import { Spinner, Switch } from "../ui/primitives";
import { TeamDialog } from "./TeamDialog";

const REASONS: Record<TeamWait, MessageKey> = {
  ask: "team.wait.ask",
  limit: "team.wait.limit",
  unclear: "team.wait.unclear",
  failed: "team.wait.failed",
};

/** Who works, who has worked since the last message, and the handoff that waits for the user. */
export function TeamBar({ team, summary }: { team: Team; summary: ThreadSummary }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const working = summary.status === "running" || summary.status === "awaiting_input";
  const handoffs = handoffCount(team);
  const setAutoHandoff = async (auto: boolean) => {
    try {
      await actions.updateTeam(summary.id, { ...setupOf(team), askEach: !auto });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };
  return (
    <div className="mx-auto mb-1.5 w-full max-w-(--chat-content-max-width)">
      {team.waiting ? <WaitingHandoff team={team} threadId={summary.id} /> : null}
      <div data-team-bar className="flex min-w-0 items-center gap-1 px-1 text-xs text-muted-foreground">
        <ul aria-label={t("team.members")} className="flex min-w-0 flex-wrap items-center gap-0.5">
          {team.members.map((member) => {
            const active = working && member.id === team.current;
            const done = !active && team.trail.includes(member.id);
            return (
              <li key={member.id}>
                <Tip label={t(member.threadId ? "team.showOnly" : "team.notStarted", { role: member.role })}>
                  <button
                    type="button"
                    aria-disabled={!member.threadId}
                    onClick={() => member.threadId && actions.openChildDrawer(member.threadId)}
                    className={cn(
                      "flex h-6 items-center gap-1 rounded-md px-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      member.threadId ? "cursor-pointer hover:bg-accent hover:text-foreground" : "cursor-default opacity-60",
                      active && "text-foreground",
                    )}
                  >
                    <AgentIcon agentId={member.agentId} className="size-3.5" />
                    <span className="max-w-32 truncate">{member.role}</span>
                    {active ? <Spinner className="size-3 text-info-foreground" aria-label={t("status.running")} /> : null}
                    {done ? <CheckIcon className="size-3 text-success-foreground" aria-label={t("team.done")} /> : null}
                  </button>
                </Tip>
              </li>
            );
          })}
        </ul>
        {handoffs > 0 ? <span className="shrink-0 tabular-nums">{t("team.handoffs", { n: handoffs, max: MAX_HANDOFFS })}</span> : null}
        <label className="ms-auto flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
          {t("team.autoHandoff")}
          <Switch checked={!team.askEach} onCheckedChange={(auto) => void setAutoHandoff(auto)} />
        </label>
        <Tip label={t("team.manage")}>
          <Button size="icon-xs" variant="ghost-muted" aria-label={t("team.manage")} onClick={() => setEditing(true)}>
            <SettingsIcon />
          </Button>
        </Tip>
      </div>
      {editing ? <TeamDialog threadId={summary.id} cwd={summary.cwd} initial={setupOf(team)} create={false} team={team} onClose={() => setEditing(false)} /> : null}
    </div>
  );
}

function WaitingHandoff({ team, threadId }: { team: Team; threadId: string }) {
  const t = useT();
  const [deciding, setDeciding] = useState(false);
  const waiting = team.waiting!;
  const role = (id: string | null) => team.members.find((member) => member.id === id)?.role ?? "?";
  const decide = (decision: { to?: string; dismiss?: boolean }) => {
    setDeciding(true);
    void actions.decideHandoff(threadId, decision).finally(() => setDeciding(false));
  };
  const targets = team.members.filter((member) => (waiting.to ? member.id === waiting.to : member.id !== waiting.from));
  return (
    <div role="status" data-team-waiting className="mb-1.5 rounded-lg border border-warning/40 bg-warning-surface/60 px-3 py-2 text-xs">
      <p className="font-medium text-foreground">{t(REASONS[waiting.reason], { from: role(waiting.from), to: role(waiting.to), max: MAX_HANDOFFS })}</p>
      {waiting.task ? <p className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-muted-foreground">{waiting.task}</p> : null}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {targets.map((member) => (
          <Button key={member.id} size="xs" disabled={deciding} onClick={() => decide({ to: member.id })}>
            <AgentIcon agentId={member.agentId} className="size-3" />
            {t("team.giveTo", { role: member.role })}
          </Button>
        ))}
        <Button size="xs" variant="ghost" disabled={deciding} onClick={() => decide({ dismiss: true })}>
          {t("team.dismiss")}
        </Button>
      </div>
    </div>
  );
}
