import { ArchiveIcon, CornerLeftDownIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ThreadSummary } from "~/api/types";
import { useT } from "~/i18n";
import { actions, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { AgentIcon } from "../AgentIcon";
import { Button } from "../ui/button";
import { Tip } from "../ui/overlay";
import { Spinner } from "../ui/primitives";
import { insertComposerBlock } from "./Composer";

/** Sessions that work for this one in Lunee. Their answers reach the agent only when the user sends them. */
export function DelegatedTrack({ summary }: { summary: ThreadSummary }) {
  const t = useT();
  const threads = useStore((s) => s.threads);
  const children = useMemo(
    () =>
      Object.values(threads)
        .filter((thread) => thread.parent?.threadId === summary.id && thread.source === "lunee" && !thread.archived)
        .sort((a, b) => (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt)),
    [threads, summary.id],
  );
  const hasChildren = summary.childCount > 0;

  useEffect(() => {
    if (hasChildren) void actions.fetchChildren(summary.id).catch((error: unknown) => toast.error(errorMessage(error)));
  }, [summary.id, hasChildren]);

  if (children.length === 0) return null;
  return (
    <ul
      aria-label={t("delegate.track")}
      data-delegated-track
      className="mx-auto mb-1.5 max-h-32 w-full max-w-(--chat-content-max-width) overflow-y-auto rounded-lg border border-border/60 bg-card/60 p-1"
    >
      {children.map((child) => (
        <DelegatedRow key={child.id} child={child} parentId={summary.id} />
      ))}
    </ul>
  );
}

function DelegatedRow({ child, parentId }: { child: ThreadSummary; parentId: string }) {
  const t = useT();
  const agentName = useStore((s) => s.agents.find((agent) => agent.id === child.agentId)?.name ?? child.agentId);
  const [loading, setLoading] = useState(false);

  const insertResult = async () => {
    setLoading(true);
    try {
      const answer = await actions.lastAnswer(child.id);
      if (answer) insertComposerBlock(parentId, `${t("delegate.resultFrom", { agent: agentName, title: child.title })}\n\n${answer}`);
      else toast.info(t("delegate.noResult"));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setLoading(false);
    }
  };

  return (
    <li className="flex h-7 min-w-0 items-center gap-1.5 ps-1.5 text-xs">
      <AgentIcon agentId={child.agentId} className="size-3.5 shrink-0" />
      <button
        type="button"
        onClick={() => actions.openChildDrawer(child.id, parentId)}
        className="min-w-0 flex-1 cursor-pointer truncate rounded-sm text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      >
        {child.title}
      </button>
      {child.status === "running" ? (
        <span className="flex shrink-0 items-center gap-1.5 pe-1.5 text-muted-foreground">
          <Spinner className="size-3 text-info-foreground" />
          {t("status.running")}
        </span>
      ) : child.status === "awaiting_input" ? (
        <Button size="xs" variant="ghost" className="shrink-0 text-warning-foreground" onClick={() => actions.navigate({ view: "thread", threadId: child.id })}>
          {t("status.awaiting_input")}
        </Button>
      ) : (
        <>
          {child.status === "error" ? <span className="shrink-0 text-destructive-foreground">{t("status.error")}</span> : null}
          <Button size="xs" variant="ghost-muted" className="shrink-0" disabled={loading} onClick={() => void insertResult()}>
            <CornerLeftDownIcon />
            {t("delegate.useResult")}
          </Button>
          <Tip label={t("thread.archive")}>
            <Button size="icon-xs" variant="ghost-muted" aria-label={t("thread.archive")} onClick={() => void actions.updateThread(child.id, { archived: true })}>
              <ArchiveIcon />
            </Button>
          </Tip>
        </>
      )}
    </li>
  );
}
