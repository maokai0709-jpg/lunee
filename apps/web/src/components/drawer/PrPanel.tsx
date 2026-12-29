import {
  AlertCircleIcon,
  AtSignIcon,
  CheckCircle2Icon,
  ClockIcon,
  ExternalLinkIcon,
  GitMergeIcon,
  LinkIcon,
  GitPullRequestIcon,
  RefreshCwIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { client } from "~/api/client";
import { useT } from "~/i18n";
import type { ForgePrStatusResult, LinkedIssue } from "~/api/types";
import { errorMessage, toast } from "~/state/toast";
import { mentionComposerText } from "../chat/Composer";
import { Markdown } from "../chat/Markdown";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger, Tip } from "../ui/overlay";
import { Input, Spinner } from "../ui/primitives";

function checkIcon(status: string, conclusion: string | null) {
  const s = (conclusion ?? status).toUpperCase();
  if (s === "SUCCESS" || s === "PASSED") return <CheckCircle2Icon className="size-3.5 shrink-0 text-success-foreground" />;
  if (s === "FAILURE" || s === "ERROR" || s === "CANCELLED" || s === "TIMED_OUT") return <XCircleIcon className="size-3.5 shrink-0 text-destructive-foreground" />;
  if (s === "PENDING" || s === "IN_PROGRESS" || s === "QUEUED") return <ClockIcon className="size-3.5 shrink-0 text-warning-foreground" />;
  return <AlertCircleIcon className="size-3.5 shrink-0 text-muted-foreground" />;
}

export function PrPanel({ threadId, cwd }: { threadId: string; cwd: string | null }) {
  const t = useT();
  const [status, setStatus] = useState<ForgePrStatusResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [acting, setActing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(false);
  const [issues, setIssues] = useState<LinkedIssue[]>([]);
  const [issueRef, setIssueRef] = useState("");
  const [linkingIssue, setLinkingIssue] = useState(false);

  const load = useCallback(async () => {
    if (!cwd) return;
    setLoading(true);
    try {
      const res = await client().request("forge.prStatus", { cwd });
      setStatus(res);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    setStatus(null);
    void load();
  }, [cwd, load]);

  const loadIssues = useCallback(async () => {
    try {
      const result = await client().request("threads.issues", { threadId });
      setIssues(result.issues);
    } catch {
      // The issue section is optional; the PR panel still works without it.
    }
  }, [threadId]);

  useEffect(() => {
    void loadIssues();
  }, [loadIssues]);

  const linkIssue = async () => {
    const reference = issueRef.trim();
    if (!reference || linkingIssue) return;
    setLinkingIssue(true);
    try {
      const result = await client().request("threads.linkIssue", { threadId, reference });
      setIssues(result.issues);
      setIssueRef("");
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setLinkingIssue(false);
    }
  };

  const unlinkIssue = async (issueId: string) => {
    try {
      const result = await client().request("threads.unlinkIssue", { threadId, issueId });
      setIssues(result.issues);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const createPr = async () => {
    if (!cwd || !title.trim()) return;
    setActing(true);
    try {
      const res = await client().request("forge.createPr", {
        cwd,
        title: title.trim(),
        body: body.trim() || null,
        baseRef: null,
        draft,
      });
      setStatus(res.status);
      setCreating(false);
      setTitle("");
      setBody("");
      toast.success(t("pr.created"));
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setActing(false);
    }
  };

  const mergePr = async (method: "squash" | "merge" | "rebase", auto = false) => {
    if (!cwd) return;
    setActing(true);
    try {
      const res = await client().request("forge.mergePr", { cwd, method, auto });
      setStatus(res.status);
      toast.success(auto ? t("pr.autoMergeEnabled") : t("pr.merged"));
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setActing(false);
    }
  };

  if (!cwd) return <p className="px-4 py-8 text-center text-sm text-muted-foreground">{t("changes.noFolder")}</p>;

  const brand = status?.forge === "gitlab" ? "GitLab MR" : "GitHub PR";
  const pr = status?.pr ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b px-3 py-1.5">
        <span className="flex items-center gap-1.5 text-xs font-medium">
          <GitPullRequestIcon className="size-3.5 text-muted-foreground" />
          {brand}
        </span>
        <Tip label={t("changes.refresh")}>
          <Button size="icon-xs" variant="ghost" disabled={loading} onClick={() => void load()}>
            {loading ? <Spinner className="size-3.5" /> : <RefreshCwIcon className="size-3.5" />}
          </Button>
        </Tip>
      </div>
      {status?.forge ? (
        <div className="border-b px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <LinkIcon className="size-3.5" />
            {t("issues.title")}
          </div>
          {issues.length > 0 ? (
            <div className="mt-2 space-y-1">
              {issues.map((issue) => (
                <div key={issue.id} className="flex items-center gap-2 rounded-md border px-2 py-1.5 text-xs">
                  <a href={issue.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate hover:underline">
                    #{issue.number} {issue.title}
                  </a>
                  <span className="shrink-0 rounded bg-accent px-1.5 py-0.5 text-[10px] text-muted-foreground">{issue.state}</span>
                  <Button size="icon-xs" variant="ghost-muted" aria-label={t("issues.remove")} title={t("issues.remove")} onClick={() => void unlinkIssue(issue.id)}>
                    <XIcon className="size-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
          <form
            className="mt-2 flex items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              void linkIssue();
            }}
          >
            <Input
              aria-label={t("issues.placeholder")}
              placeholder={t("issues.placeholder")}
              value={issueRef}
              disabled={linkingIssue}
              onChange={(event) => setIssueRef(event.target.value)}
              className="h-7 text-xs"
            />
            <Button type="submit" size="xs" disabled={!issueRef.trim() || linkingIssue}>
              {t("issues.link")}
            </Button>
          </form>
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {loading && !status ? (
          <div className="flex justify-center py-8">
            <Spinner className="size-4 text-muted-foreground" />
          </div>
        ) : !status?.forge ? (
          <p className="py-8 text-center text-xs text-muted-foreground">{t("pr.noRemote")}</p>
        ) : !status.cliAvailable ? (
          <div className="space-y-2 rounded-lg border bg-muted/40 p-3 text-xs">
            <p className="font-medium">{t("pr.cliMissing", { cli: status.forge === "gitlab" ? "glab" : "gh" })}</p>
            <p className="text-muted-foreground">{t("pr.cliInstallHint", { brand })}</p>
          </div>
        ) : !status.authenticated ? (
          <div className="space-y-2 rounded-lg border bg-muted/40 p-3 text-xs">
            <p className="font-medium">{t("pr.notSignedIn", { brand })}</p>
            <p className="font-mono text-muted-foreground">{status.forge === "gitlab" ? "glab auth login" : "gh auth login"}</p>
          </div>
        ) : pr ? (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-sm font-medium leading-snug">
                    {pr.title} <span className="font-mono text-xs text-muted-foreground">#{pr.number}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="rounded bg-accent px-1.5 py-0.5 font-medium text-foreground">{pr.isDraft ? t("pr.draft") : pr.state}</span>
                    <span className="font-mono">{pr.headRef} → {pr.baseRef}</span>
                    {pr.reviewDecision ? <span>· {pr.reviewDecision}</span> : null}
                    {(() => {
                      const failed = pr.checks.filter((c) => {
                        const s = (c.conclusion ?? c.status).toUpperCase();
                        return s === "FAILURE" || s === "ERROR" || s === "CANCELLED" || s === "TIMED_OUT";
                      }).length;
                      return failed > 0 ? (
                        <span className="rounded bg-destructive/15 px-1.5 py-0.5 font-medium text-destructive-foreground">
                          {failed} failed
                        </span>
                      ) : null;
                    })()}
                  </div>
                </div>
                <a href={pr.url} target="_blank" rel="noreferrer" className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
                  <ExternalLinkIcon className="size-3.5" />
                </a>
              </div>
              {pr.state.toUpperCase() === "OPEN" || pr.state.toUpperCase() === "OPENED" ? (
                <div className="flex items-center gap-2 pt-1">
                  <Menu>
                    <MenuTrigger render={<Button size="xs" disabled={acting} />}>
                      <GitMergeIcon className="size-3.5" />
                      {t("pr.merge")}
                    </MenuTrigger>
                    <MenuPopup align="start" className="w-44">
                      <MenuItem onClick={() => void mergePr("squash")}>Merge (squash)</MenuItem>
                      <MenuItem onClick={() => void mergePr("merge")}>Merge (merge)</MenuItem>
                      <MenuItem onClick={() => void mergePr("rebase")}>Merge (rebase)</MenuItem>
                      <MenuItem onClick={() => void mergePr("squash", true)}>Auto merge (squash)</MenuItem>
                    </MenuPopup>
                  </Menu>
                  {pr.autoMerge ? <span className="text-[11px] text-success-foreground">{t("pr.autoMergeEnabled")}</span> : null}
                </div>
              ) : null}
            </div>

            {pr.body ? (
              <div className="rounded-lg border bg-muted/30 p-2.5 text-xs">
                <Markdown text={pr.body} />
              </div>
            ) : null}

            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">Checks ({pr.checks.length})</div>
              {pr.checks.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t("pr.noChecks")}</p>
              ) : (
                <div className="divide-y rounded-lg border">
                  {pr.checks.map((c, idx) => (
                    <div key={`${c.name}-${idx}`} className="flex items-center gap-2 px-2.5 py-1.5 text-xs">
                      {checkIcon(c.status, c.conclusion)}
                      <span className="min-w-0 flex-1 truncate">{c.name}</span>
                      {c.url ? (
                        <a href={c.url} target="_blank" rel="noreferrer" className="text-muted-foreground hover:text-foreground">
                          <ExternalLinkIcon className="size-3" />
                        </a>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">{t("pr.activityTitle", { n: pr.comments.length })}</div>
              {pr.comments.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t("pr.noComments")}</p>
              ) : (
                <div className="space-y-2">
                  {pr.comments.map((c) => (
                    <div key={c.id} className="rounded-lg border bg-muted/20 p-2.5 text-xs">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="font-medium">{c.author}</span>
                        <Tip label={t("files.addToChat")}>
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            onClick={() => mentionComposerText(threadId, `PR #${pr.number} comment by ${c.author}:\n${c.body}`)}
                          >
                            <AtSignIcon className="size-3" />
                          </Button>
                        </Tip>
                      </div>
                      <div className="whitespace-pre-wrap break-words text-muted-foreground">{c.body}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : creating ? (
          <div className="space-y-2.5">
            <input
              value={title}
              placeholder={t("pr.titlePlaceholder", { brand })}
              onChange={(e) => setTitle(e.target.value)}
              className="h-8 w-full rounded-md border bg-background px-2.5 text-xs outline-none focus:border-ring"
            />
            <textarea
              rows={5}
              value={body}
              placeholder={t("pr.bodyPlaceholder")}
              onChange={(e) => setBody(e.target.value)}
              className="w-full rounded-md border bg-background p-2.5 text-xs outline-none focus:border-ring"
            />
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />
              {t("pr.createDraft")}
            </label>
            <div className="flex gap-2">
              <Button size="xs" disabled={acting || !title.trim()} onClick={() => void createPr()}>
                {acting ? <Spinner className="size-3" /> : null}
                {t("pr.create")}
              </Button>
              <Button size="xs" variant="outline" onClick={() => setCreating(false)}>
                {t("common.cancel")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <p className="text-sm font-medium">{t("pr.none", { brand })}</p>
            <p className="max-w-56 text-xs text-muted-foreground">{status.error || t("pr.noneHint")}</p>
            <Button size="xs" onClick={() => setCreating(true)}>
              {t("pr.createBrand", { brand })}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
