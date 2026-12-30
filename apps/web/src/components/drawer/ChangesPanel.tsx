import {
  ArchiveIcon,
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  AtSignIcon,
  CheckIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  Columns2Icon,
  CopyIcon,
  FileDiffIcon,
  GitBranchIcon,
  GitBranchPlusIcon,
  GitCommitHorizontalIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  MessageSquarePlusIcon,
  MinusIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  Rows2Icon,
  SearchIcon,
  SendIcon,
  SparklesIcon,
  Trash2Icon,
  Undo2Icon,
  WrapTextIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { client } from "~/api/client";
import type {
  GitCommitInfo,
  GitDiffMode,
  GitDiffResult,
  GitFileChange,
  GitStashEntry,
  Item,
  ToolContent,
} from "~/api/types";
import { type MessageKey, useLang, useT } from "~/i18n";
import { cn, copyText } from "~/lib/utils";
import { actions, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { mentionComposerPath, mentionComposerText } from "../chat/Composer";
import { ThreadCwdContext } from "../chat/threadContext";
import { diffStats } from "../chat/diffLines";
import { DiffBlock } from "../chat/ToolDetails";
import { omittedBody } from "../chat/subagent";
import { ToolBodyLoader } from "../chat/toolBody";
import { OpenFileButton } from "../OpenFileButton";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogPopup,
  DialogTitle,
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
  Tip,
} from "../ui/overlay";
import { Spinner } from "../ui/primitives";
import { CommitGraph } from "./CommitGraph";
import { DrawerHeader } from "./DrawerHeader";
import { PrPanel } from "./PrPanel";

const MAX_DIFF_CONCURRENCY = 4;

/** Converts a repo-root-relative path into a path relative to the thread's working directory. */
function relativePathForCwd(repoRoot: string | null | undefined, threadCwd: string | null, repoRelPath: string): string {
  if (!repoRoot || !threadCwd) return repoRelPath;
  const isWin = /^(?:[a-z]:[\\/]|\\\\)/i.test(repoRoot);
  const sep = (s: string) => (isWin ? s.replace(/^\\\\\?\\/, "").replace(/\\/g, "/") : s).replace(/\/+$/, "");
  const cleanRoot = sep(repoRoot);
  const cleanCwd = sep(threadCwd);
  const rel = (isWin ? repoRelPath.replace(/\\/g, "/") : repoRelPath).replace(/^\/+/, "");
  const norm = (s: string) => (isWin ? s.toLowerCase() : s);
  if (norm(cleanRoot) === norm(cleanCwd)) return rel;
  if (!norm(cleanCwd).startsWith(`${norm(cleanRoot)}/`)) return rel;
  const cwdSub = cleanCwd.slice(cleanRoot.length + 1).split("/").filter(Boolean);
  const targetParts = rel.split("/").filter(Boolean);
  let common = 0;
  while (common < cwdSub.length && common < targetParts.length && norm(cwdSub[common]!) === norm(targetParts[common]!)) {
    common += 1;
  }
  const ups = Array.from({ length: cwdSub.length - common }, () => "..");
  return [...ups, ...targetParts.slice(common)].join("/") || ".";
}

type DiffContent = Extract<ToolContent, { type: "diff" }>;

export interface EditedFile {
  path: string;
  additions: number;
  deletions: number;
  blocks: DiffContent[];
  /** Edits whose text the history page left out. */
  omitted: string[];
}

const EDIT_KINDS = new Set(["edit", "delete", "move"]);
type BlockStats = { path: string; block: DiffContent | null; additions: number; deletions: number };
/** Items keep their identity until they change, so diff stats are computed once per item. */
const statsCache = new WeakMap<Item, BlockStats[]>();

function blockStats(item: Extract<Item, { type: "tool_call" }>) {
  let cached = statsCache.get(item);
  if (!cached) {
    cached =
      omittedBody(item)?.files.map((file) => ({ ...file, block: null })) ??
      item.content.flatMap((block) => (block.type === "diff" ? [{ path: block.path, block, ...diffStats([block]) }] : []));
    statsCache.set(item, cached);
  }
  return cached;
}

export function editedFiles(items: Item[]): EditedFile[] {
  const files = new Map<string, EditedFile>();
  for (const item of items) {
    if (item.type !== "tool_call" || !EDIT_KINDS.has(item.kind) || item.status === "failed") continue;
    for (const { path, block, additions, deletions } of blockStats(item)) {
      const entry = files.get(path) ?? { path, additions: 0, deletions: 0, blocks: [], omitted: [] };
      entry.additions += additions;
      entry.deletions += deletions;
      if (block) entry.blocks.push(block);
      else if (!entry.omitted.includes(item.id)) entry.omitted.push(item.id);
      files.set(path, entry);
    }
  }
  return [...files.values()];
}

export function useEditedFiles(threadId: string) {
  const items = useStore((s) => s.open[threadId]?.items);
  return useMemo(() => editedFiles(items ?? []), [items]);
}

export interface TurnEdits {
  turnId: string;
  label: string | null;
  number: number;
  files: EditedFile[];
}

/** Groups the files edited by tool calls under the user turn that caused them. */
export function turnsWithEdits(items: Item[]): TurnEdits[] {
  const grouped = new Map<string, Item[]>();
  const labels = new Map<string, string>();
  const order: string[] = [];
  for (const item of items) {
    if (!item.turnId) continue;
    if (!grouped.has(item.turnId)) {
      grouped.set(item.turnId, []);
      order.push(item.turnId);
    }
    grouped.get(item.turnId)!.push(item);
    if (item.type === "user_message" && !labels.has(item.turnId)) {
      const text = item.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (text) labels.set(item.turnId, text.length > 100 ? `${text.slice(0, 99)}…` : text);
    }
  }
  return order
    .map((turnId, index) => ({ turnId, label: labels.get(turnId) ?? null, number: index + 1, files: editedFiles(grouped.get(turnId) ?? []) }))
    .filter((turn) => turn.files.length > 0)
    .reverse();
}

const STATUS_LETTER: Record<string, string> = { modified: "M", added: "A", deleted: "D", renamed: "R", untracked: "U", conflict: "C" };
const STATUS_CLASS: Record<string, string> = {
  modified: "text-warning-foreground",
  added: "text-success-foreground",
  untracked: "text-success-foreground",
  deleted: "text-destructive-foreground",
  conflict: "text-destructive-foreground",
  renamed: "text-info-foreground",
};

function splitPath(path: string) {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return index < 0 ? { dir: "", name: path } : { dir: path.slice(0, index + 1), name: path.slice(index + 1) };
}

function Counts({ additions, deletions }: { additions: number | null; deletions: number | null }) {
  if (!additions && !deletions) return null;
  return (
    <span className="shrink-0 font-mono text-xs tabular-nums">
      {additions ? <span className="text-diff-addition-foreground">+{additions}</span> : null}
      {additions && deletions ? " " : null}
      {deletions ? <span className="text-diff-deletion-foreground">−{deletions}</span> : null}
    </span>
  );
}

interface ReviewComment {
  id: string;
  path: string;
  line: number;
  text: string;
}

type DiffState = { loading: true } | { loading: false; result: GitDiffResult | null; error: string | null };

interface SplitRow {
  leftNum: number | null;
  left: string;
  leftKind: "ctx" | "del" | "empty";
  rightNum: number | null;
  right: string;
  rightKind: "ctx" | "add" | "empty";
}

function buildSplitRows(diff: string): SplitRow[] {
  const rows: SplitRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  let delQueue: { num: number; text: string }[] = [];
  let addQueue: { num: number; text: string }[] = [];
  const flush = () => {
    const n = Math.max(delQueue.length, addQueue.length);
    for (let i = 0; i < n; i += 1) {
      const d = delQueue[i];
      const a = addQueue[i];
      rows.push({
        leftNum: d?.num ?? null,
        left: d?.text ?? "",
        leftKind: d ? "del" : "empty",
        rightNum: a?.num ?? null,
        right: a?.text ?? "",
        rightKind: a ? "add" : "empty",
      });
    }
    delQueue = [];
    addQueue = [];
  };
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("@@")) {
      flush();
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(raw);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      continue;
    }
    if (raw.startsWith("diff --git") || raw.startsWith("index ") || raw.startsWith("---") || raw.startsWith("+++")) continue;
    if (raw.startsWith("-")) {
      delQueue.push({ num: oldLine++, text: raw.slice(1) });
    } else if (raw.startsWith("+")) {
      addQueue.push({ num: newLine++, text: raw.slice(1) });
    } else if (raw.startsWith(" ")) {
      flush();
      rows.push({ leftNum: oldLine++, left: raw.slice(1), leftKind: "ctx", rightNum: newLine++, right: raw.slice(1), rightKind: "ctx" });
    }
  }
  flush();
  return rows;
}

export function SplitDiffView({
  diff,
  wrap,
  onAddComment,
}: {
  diff: string;
  wrap: boolean;
  onAddComment?: (line: number) => void;
}) {
  const t = useT();
  const rows = useMemo(() => buildSplitRows(diff), [diff]);
  return (
    <div className="overflow-x-auto font-mono text-[11px] leading-5">
      <table className="w-full border-collapse">
        <tbody>
          {rows.map((r, idx) => (
            <tr key={idx} className="align-top">
              <td className={cn("w-9 select-none border-r px-1.5 text-right text-muted-foreground/60 tabular-nums", r.leftKind === "del" && "bg-diff-deletion/20")}>
                {r.leftNum ?? ""}
              </td>
              <td
                className={cn(
                  "w-1/2 border-r px-2",
                  wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
                  r.leftKind === "del" && "bg-diff-deletion/15 text-diff-deletion-foreground",
                  r.leftKind === "empty" && "bg-muted/30",
                )}
              >
                {r.left || " "}
              </td>
              <td
                onClick={() => r.rightNum && onAddComment?.(r.rightNum)}
                className={cn(
                  "w-9 select-none border-r px-1.5 text-right text-muted-foreground/60 tabular-nums",
                  onAddComment && "cursor-pointer hover:text-foreground",
                  r.rightKind === "add" && "bg-diff-addition/20",
                )}
                title={onAddComment ? t("changes.addReviewHint") : undefined}
              >
                {r.rightNum ?? ""}
              </td>
              <td
                className={cn(
                  "w-1/2 px-2",
                  wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
                  r.rightKind === "add" && "bg-diff-addition/15 text-diff-addition-foreground",
                  r.rightKind === "empty" && "bg-muted/30",
                )}
              >
                {r.right || " "}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Expanded({ children }: { children: React.ReactNode }) {
  return <div className="mx-2 mt-0.5 mb-2 overflow-hidden rounded-lg border bg-muted/60 dark:bg-white/[0.02]">{children}</div>;
}

function EditedFilesList({
  files,
  threadId,
  open,
  setOpen,
  prefix,
}: {
  files: EditedFile[];
  threadId: string;
  open: Record<string, boolean>;
  setOpen: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  prefix: string;
}) {
  return (
    <>
      {files.map((file) => {
        const key = `${prefix}:${file.path}`;
        return (
          <div key={file.path}>
            <div
              role="button"
              tabIndex={0}
              onClick={() => setOpen((cur) => ({ ...cur, [key]: !cur[key] }))}
              className="flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-xs hover:bg-accent/60"
            >
              <ChevronRightIcon className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open[key] && "rotate-90")} />
              <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
              <Counts additions={file.additions} deletions={file.deletions} />
            </div>
            {open[key] ? (
              <Expanded>
                {file.omitted.length > 0 ? (
                  <div className="flex justify-center px-3 py-2">
                    <ToolBodyLoader threadId={threadId} itemIds={file.omitted} />
                  </div>
                ) : null}
                {file.blocks.map((block, index) => (
                  <div key={index} className={cn(index > 0 && "border-t")}>
                    <DiffBlock block={block} bare />
                  </div>
                ))}
              </Expanded>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

export function ChangesPanel({ threadId, embedded }: { threadId: string; embedded?: boolean }) {
  const t = useT();
  const lang = useLang();
  const summary = useStore((s) => s.threads[threadId] ?? s.open[threadId]?.summary);
  const cwd = summary?.cwd ?? null;
  const canMention = !!summary?.resumable;
  const status = useStore((s) => (cwd ? s.gitStatus[cwd] : undefined));
  const statusError = useStore((s) => (cwd ? s.gitStatusErrors[cwd] : undefined));
  const edited = useEditedFiles(threadId);
  const items = useStore((s) => s.open[threadId]?.items);
  const turns = useMemo(() => turnsWithEdits(items ?? []), [items]);

  const [mode, setMode] = useState<GitDiffMode>("uncommitted");
  const [turnId, setTurnId] = useState<string | null>(null);
  const [view, setView] = useState<"changes" | "graph" | "branches" | "pr">("changes");
  const [branchQuery, setBranchQuery] = useState("");
  const [newBranchName, setNewBranchName] = useState("");
  const [graphQuery, setGraphQuery] = useState("");
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">("unified");
  const [hideWhitespace, setHideWhitespace] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [acting, setActing] = useState(false);
  const [generatingCommit, setGeneratingCommit] = useState(false);
  const [modeFiles, setModeFiles] = useState<GitFileChange[] | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [diffs, setDiffs] = useState<Record<string, DiffState>>({});
  const [commitMsg, setCommitMsg] = useState("");
  const [commits, setCommits] = useState<GitCommitInfo[]>([]);
  const [selectedCommit, setSelectedCommit] = useState<{ sha: string; subject: string; files: GitFileChange[]; compareHead?: boolean } | null>(null);
  const [commitRefDialog, setCommitRefDialog] = useState<{ kind: "createBranch" | "createTag"; target: string; shortSha: string; value: string } | null>(null);
  const [resetDialog, setResetDialog] = useState<{ target: string; shortSha: string; subject: string } | null>(null);
  const [stashes, setStashes] = useState<GitStashEntry[]>([]);
  const [stashOpen, setStashOpen] = useState(false);
  const [stashMsg, setStashMsg] = useState("");
  const [branches, setBranches] = useState<string[]>([]);
  const [branchDialog, setBranchDialog] = useState<{ open: boolean; target: string; dirtyPrompt: boolean }>({ open: false, target: "", dirtyPrompt: false });
  const [renameDialog, setRenameDialog] = useState<{ open: boolean; value: string }>({ open: false, value: "" });
  const [discardConfirm, setDiscardConfirm] = useState<{ path?: string; all?: boolean } | null>(null);
  const [reviewComments, setReviewComments] = useState<ReviewComment[]>([]);
  const [commentDraft, setCommentDraft] = useState<{ path: string; line: number; text: string } | null>(null);

  const seqRef = useRef(0);
  const cwdRef = useRef<string | null>(cwd);
  cwdRef.current = cwd;
  const queueRef = useRef<{ file: GitFileChange; key: string; commitSha?: string; compareHead?: boolean }[]>([]);
  const activeLoadsRef = useRef(0);

  const repo = status?.isRepo ? status : null;
  const conflictFiles = useMemo(
    () => (repo?.files ?? []).filter((file) => file.status === "conflict"),
    [repo?.files],
  );
  const openCwd = repo?.root ?? cwd;

  const pumpQueue = () => {
    const seq = seqRef.current;
    const targetCwd = cwdRef.current;
    if (!targetCwd) return;
    while (activeLoadsRef.current < MAX_DIFF_CONCURRENCY && queueRef.current.length > 0) {
      const task = queueRef.current.shift()!;
      activeLoadsRef.current += 1;
      client()
        .request("workspace.gitDiff", {
          cwd: targetCwd,
          path: task.file.path,
          mode: task.commitSha ? undefined : mode,
          baseRef: repo?.baseRef ?? undefined,
          commitSha: task.commitSha,
          compareHead: task.compareHead || undefined,
          hideWhitespace: hideWhitespace || undefined,
        })
        .then((result) => {
          if (seqRef.current !== seq) return;
          setDiffs((current) => ({ ...current, [task.key]: { loading: false, result, error: null } }));
        })
        .catch((error: unknown) => {
          if (seqRef.current !== seq) return;
          setDiffs((current) => ({ ...current, [task.key]: { loading: false, result: null, error: errorMessage(error) } }));
        })
        .finally(() => {
          activeLoadsRef.current = Math.max(0, activeLoadsRef.current - 1);
          pumpQueue();
        });
    }
  };

  const enqueueDiff = (file: GitFileChange, key: string, commitSha?: string, compareHead?: boolean) => {
    if (!cwd) return;
    const existing = diffs[key];
    if (existing?.loading || (existing && !existing.error)) return;
    if (queueRef.current.some((q) => q.key === key)) return;
    setDiffs((current) => ({ ...current, [key]: { loading: true } }));
    queueRef.current.push({ file, key, commitSha, compareHead });
    pumpQueue();
  };

  const refresh = useCallback(() => {
    if (!cwd) return;
    seqRef.current += 1;
    queueRef.current = [];
    setRefreshing(true);
    setDiffs({});
    const tasks: Promise<unknown>[] = [actions.refreshGitStatus(cwd)];
    if (mode !== "uncommitted") {
      tasks.push(
        client()
          .request("workspace.gitChanges", { cwd, mode })
          .then((res) => setModeFiles(res.files))
          .catch(() => setModeFiles([])),
      );
    } else {
      setModeFiles(null);
    }
    if (view === "graph") {
      tasks.push(
        client()
          .request("workspace.gitCommits", { cwd, allRefs: true })
          .then((res) => setCommits(res.commits))
          .catch(() => setCommits([])),
      );
    }
    if (view === "branches") {
      tasks.push(
        client()
          .request("workspace.branches", { cwd })
          .then((res) => setBranches(res.branches))
          .catch(() => setBranches([])),
      );
    }
    void Promise.allSettled(tasks).finally(() => setRefreshing(false));
  }, [cwd, mode, view]);

  useEffect(() => {
    setOpen({});
    setSelectedCommit(null);
    refresh();
    return () => {
      seqRef.current += 1;
      queueRef.current = [];
    };
  }, [cwd, mode, view, hideWhitespace]);

  useEffect(() => {
    if (!cwd || !repo) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void actions.refreshGitStatus(cwd);
    }, 5000);
    return () => window.clearInterval(id);
  }, [cwd, !!repo]);

  const applyOp = async (promise: Promise<{ message: string; status: NonNullable<typeof status> }>) => {
    setActing(true);
    try {
      const res = await promise;
      toast.success(res.message);
      refresh();
    } catch (err) {
      toast.error(errorMessage(err));
      refresh();
    } finally {
      setActing(false);
    }
  };

  const handoffConflictResolution = () => {
    if (!canMention || conflictFiles.length === 0) return;
    const branch = repo?.branch ?? "HEAD";
    const list = conflictFiles.map((file) => `- ${file.path}`).join("\n");
    mentionComposerText(
      threadId,
      t("changes.conflictPrompt", { branch, list }),
    );
  };

  const handoffCommitMessage = () => {
    if (!canMention) return;
    const scope = (repo?.stagedCount ?? 0) > 0 ? t("changes.scopeStaged") : t("changes.scopeWorking");
    const langHint = t("changes.commitLangHint");
    mentionComposerText(
      threadId,
      t("changes.commitPrompt", { scope, langHint }),
    );
  };

  const generateCommitMessage = async () => {
    if (!cwd || generatingCommit) return;
    setGeneratingCommit(true);
    try {
      const res = await client().request("workspace.gitGenerateCommitMessage", {
        cwd,
        agentId: summary?.agentId ?? undefined,
        language: lang,
      });
      setCommitMsg(res.message);
    } catch (err) {
      const msg = errorMessage(err);
      if (canMention && /does not support/i.test(msg)) {
        handoffCommitMessage();
        toast.info(t("changes.commitFallbackInfo"));
      } else {
        toast.error(msg);
      }
    } finally {
      setGeneratingCommit(false);
    }
  };

  const loadStashes = async () => {
    if (!cwd) return;
    try {
      const res = await client().request("workspace.gitStashList", { cwd });
      setStashes(res.stashes);
      setStashOpen(true);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const loadBranches = async () => {
    if (!cwd) return;
    try {
      const res = await client().request("workspace.branches", { cwd });
      setBranches(res.branches);
      setBranchDialog({ open: true, target: "", dirtyPrompt: false });
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const attemptSwitchBranch = async (branch: string, stashFirst = false) => {
    if (!cwd) return;
    if (repo?.dirty && !stashFirst) {
      setBranchDialog({ open: true, target: branch, dirtyPrompt: true });
      return;
    }
    setActing(true);
    try {
      if (stashFirst) {
        await client().request("workspace.gitStashSave", { cwd, message: `Auto-stash before switching to ${branch}`, includeUntracked: true });
      }
      await client().request("workspace.switchBranch", { cwd, branch, create: false });
      setBranchDialog({ open: false, target: "", dirtyPrompt: false });
      toast.success(t("changes.switchedTo", { branch }));
      refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setActing(false);
    }
  };

  const openCommit = async (c: GitCommitInfo, compareHead = false) => {
    if (!cwd) return;
    try {
      const res = await client().request("workspace.gitCommitFiles", { cwd, sha: c.sha, compareHead: compareHead || undefined });
      setSelectedCommit({ sha: res.sha, subject: compareHead ? t("changes.compareHeadTitle", { sha: c.shortSha, subject: res.subject }) : res.subject, files: res.files, compareHead });
      setOpen({});
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const sendReviewFeedback = () => {
    if (reviewComments.length === 0) return;
    const body = [
      t("changes.reviewPromptHeader"),
      "",
      ...reviewComments.map((c) => `- \`${c.path}:${c.line}\`: ${c.text}`),
    ].join("\n");
    mentionComposerText(threadId, body);
    setReviewComments([]);
    toast.success(t("changes.reviewSent"));
  };

  const turnMode = view === "changes" && turnId !== null;
  const selectedTurn = turnMode ? (turns.find((turn) => turn.turnId === turnId) ?? turns[0] ?? null) : null;
  const files = turnMode ? [] : mode === "uncommitted" ? (repo?.files ?? []) : (modeFiles ?? []);
  const showEdited = !!status && !repo && !turnMode && mode === "uncommitted" && view === "changes" && edited.length > 0 && files.length === 0;
  const activeKeys = turnMode
    ? (selectedTurn?.files.map((file) => `t:${file.path}`) ?? [])
    : showEdited
      ? edited.map((f) => `e:${f.path}`)
      : files.map((f) => `g:${f.path}`);
  const allExpanded = activeKeys.length > 0 && activeKeys.every((k) => open[k]);

  const toggleAll = () => {
    if (allExpanded) {
      setOpen({});
      return;
    }
    const next: Record<string, boolean> = {};
    for (const k of activeKeys) next[k] = true;
    setOpen(next);
    if (!showEdited && !turnMode) {
      for (const f of files) enqueueDiff(f, `g:${f.path}`);
    }
  };

  const renderDiffBody = (key: string, file: GitFileChange, commitSha?: string) => {
    const state = diffs[key];
    if (!state || state.loading) {
      return (
        <div className="flex justify-center py-3">
          <Spinner className="size-3.5 text-muted-foreground" />
        </div>
      );
    }
    if (state.error) return <p className="px-3 py-2 text-xs text-destructive-foreground">{state.error}</p>;
    const result = state.result;
    if (!result) return null;
    if (result.binary) return <p className="px-3 py-2 text-xs text-muted-foreground">{t("changes.binary")}</p>;
    if (!result.diff && result.newText === null && result.oldText === null) {
      return <p className="px-3 py-2 text-xs text-muted-foreground">{t("changes.noText")}</p>;
    }
    const fileComments = reviewComments.filter((c) => c.path === file.path);
    return (
      <>
        {diffStyle === "split" && result.diff ? (
          <SplitDiffView diff={result.diff} wrap={wrapLines} onAddComment={(line) => setCommentDraft({ path: file.path, line, text: "" })} />
        ) : (
          <div className={cn(wrapLines && "[&_pre]:whitespace-pre-wrap [&_pre]:break-all")}>
            <DiffBlock block={{ type: "diff", path: file.path, oldText: result.oldText, newText: result.newText, unified: result.diff }} bare />
          </div>
        )}
        {result.truncated ? <p className="border-t px-3 py-1.5 text-xs text-muted-foreground">{t("changes.truncated")}</p> : null}
        {!commitSha ? (
          <div className="flex items-center justify-between border-t px-2 py-1">
            <div className="text-[10px] text-muted-foreground">{fileComments.length > 0 ? t("changes.reviewCount", { n: fileComments.length }) : ""}</div>
            <Button size="xs" variant="ghost-muted" onClick={() => setCommentDraft({ path: file.path, line: 1, text: "" })}>
              <MessageSquarePlusIcon className="size-3" />
              {t("changes.addComment")}
            </Button>
          </div>
        ) : null}
        {fileComments.length > 0 ? (
          <div className="space-y-1 border-t bg-background/60 p-2">
            {fileComments.map((c) => (
              <div key={c.id} className="flex items-start justify-between gap-2 rounded border bg-muted/40 px-2 py-1 text-xs">
                <span className="min-w-0 break-words">
                  <span className="me-1.5 font-mono text-muted-foreground">:{c.line}</span>
                  {c.text}
                </span>
                <button
                  type="button"
                  onClick={() => setReviewComments((cur) => cur.filter((x) => x.id !== c.id))}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3" />
                </button>
              </div>
            ))}
          </div>
        ) : null}
      </>
    );
  };

  const renderFileRow = (file: GitFileChange, key: string, commitSha?: string, compareHead?: boolean) => {
    const { dir, name } = splitPath(file.path);
    const isOpen = !!open[key];
    return (
      <div key={key}>
        <div
          role="button"
          tabIndex={0}
          aria-expanded={isOpen}
          onClick={() => {
            const next = !open[key];
            setOpen((cur) => ({ ...cur, [key]: next }));
            if (next) enqueueDiff(file, key, commitSha, compareHead);
          }}
          onKeyDown={(e) => {
            if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
              e.preventDefault();
              const next = !open[key];
              setOpen((cur) => ({ ...cur, [key]: next }));
              if (next) enqueueDiff(file, key, commitSha, compareHead);
            }
          }}
          title={file.path}
          className="group/file flex h-8 cursor-pointer select-none items-center gap-1.5 rounded-md px-2 text-sm outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronRightIcon className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", isOpen && "rotate-90")} />
          <span
            className={cn("w-3 shrink-0 text-center font-mono text-[11px] font-semibold", STATUS_CLASS[file.status] ?? "text-muted-foreground")}
            title={t(`changes.status.${STATUS_LETTER[file.status] ? file.status : "other"}` as MessageKey)}
          >
            {STATUS_LETTER[file.status] ?? "?"}
          </span>
          <span className="flex min-w-0 flex-1 items-baseline overflow-hidden font-mono text-xs">
            {dir ? <span className="min-w-0 shrink truncate text-muted-foreground">{dir}</span> : null}
            <span className="min-w-0 max-w-full shrink-0 truncate text-foreground">{name}</span>
          </span>
          <Counts additions={file.additions} deletions={file.deletions} />
          <div className="hidden shrink-0 items-center gap-0.5 group-hover/file:flex group-focus-within/file:flex" onClick={(e) => e.stopPropagation()}>
            {mode === "uncommitted" && !commitSha && cwd ? (
              <>
                <Tip label={file.staged ? t("changes.unstage") : t("changes.stage")}>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    className="size-6"
                    disabled={acting}
                    onClick={() => void applyOp(client().request("workspace.gitStage", { cwd, paths: [file.path], all: false, unstage: file.staged }))}
                  >
                    {file.staged ? <MinusIcon className="size-3.5" /> : <PlusIcon className="size-3.5" />}
                  </Button>
                </Tip>
                <Tip label={t("files.discard")}>
                  <Button size="icon-xs" variant="ghost-muted" className="size-6" disabled={acting} onClick={() => setDiscardConfirm({ path: file.path })}>
                    <Undo2Icon className="size-3.5" />
                  </Button>
                </Tip>
              </>
            ) : null}
            {canMention ? (
              <Tip label={t("changes.mentionFile")}>
                <Button size="icon-xs" variant="ghost-muted" className="size-6" onClick={() => mentionComposerPath(threadId, relativePathForCwd(repo?.root, cwd, file.path))}>
                  <AtSignIcon className="size-3.5" />
                </Button>
              </Tip>
            ) : null}
            <Tip label={t("open.copyFilePath")}>
              <Button size="icon-xs" variant="ghost-muted" className="size-6" onClick={() => void copyText(file.path).then((ok) => ok && toast.success(t("common.copied")))}>
                <CopyIcon className="size-3.5" />
              </Button>
            </Tip>
            <OpenFileButton cwd={openCwd} path={file.path} />
          </div>
        </div>
        {isOpen ? <Expanded>{renderDiffBody(key, file, commitSha)}</Expanded> : null}
      </div>
    );
  };

  return (
    <>
      {!embedded ? (
        <DrawerHeader>
          <FileDiffIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate text-sm font-medium">{t("changes.title")}</span>
          <div className="ms-auto flex shrink-0 items-center gap-0.5">
            <Tip label={t("common.close")}>
              <Button size="icon-sm" variant="ghost" aria-label={t("common.close")} onClick={actions.closeDrawer}>
                <XIcon />
              </Button>
            </Tip>
          </div>
        </DrawerHeader>
      ) : null}

      {repo ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1.5">
          <Button size="xs" variant="outline" className="h-6 max-w-36 gap-1 font-mono text-[11px]" onClick={() => void loadBranches()}>
            <GitBranchIcon className="size-3 shrink-0" />
            <span className="truncate">{repo.branch ?? "HEAD"}</span>
          </Button>
          {(repo.ahead > 0 || repo.behind > 0) ? (
            <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
              {repo.ahead > 0 ? <span className="inline-flex items-center"><ArrowUpIcon className="size-2.5" />{repo.ahead}</span> : null}
              {repo.behind > 0 ? <span className="inline-flex items-center"><ArrowDownIcon className="size-2.5" />{repo.behind}</span> : null}
            </span>
          ) : null}
          <div className="ms-auto flex items-center gap-0.5">
            <Tip label="Pull">
              <Button size="icon-xs" variant="ghost" disabled={acting || !cwd} onClick={() => cwd && void applyOp(client().request("workspace.gitPull", { cwd }))}>
                <ArrowDownIcon className="size-3.5" />
              </Button>
            </Tip>
            <Tip label="Push">
              <Button size="icon-xs" variant="ghost" disabled={acting || !cwd} onClick={() => cwd && void applyOp(client().request("workspace.gitPush", { cwd }))}>
                <ArrowUpIcon className="size-3.5" />
              </Button>
            </Tip>
            <Menu>
              <MenuTrigger render={<Button size="icon-xs" variant="ghost" aria-label={t("changes.moreGitActions")} />}>
                <MoreHorizontalIcon className="size-3.5" />
              </MenuTrigger>
              <MenuPopup align="end" className="w-48">
                <MenuItem disabled={acting} onClick={() => cwd && void applyOp(client().request("workspace.gitPullAndPush", { cwd }))}>
                  <ArrowUpDownIcon />
                  {t("changes.pullAndPush")}
                </MenuItem>
                <MenuItem onClick={() => setRenameDialog({ open: true, value: repo.branch ?? "" })}>
                  <PencilIcon />
                  {t("changes.renameBranch")}
                </MenuItem>
                <MenuItem onClick={() => void loadStashes()}>
                  <ArchiveIcon />
                  {t("changes.stashManage")}
                </MenuItem>
                {repo.baseRef ? (
                  <MenuItem disabled={acting} onClick={() => cwd && void applyOp(client().request("workspace.gitMerge", { cwd, target: repo.baseRef! }))}>
                    <GitMergeIcon />
                    {t("changes.updateFrom", { base: repo.baseRef })}
                  </MenuItem>
                ) : null}
                <MenuSeparator />
                <MenuItem onClick={() => setDiffStyle((s) => (s === "unified" ? "split" : "unified"))}>
                  {diffStyle === "unified" ? <Columns2Icon /> : <Rows2Icon />}
                  {diffStyle === "unified" ? t("changes.switchSplit") : t("changes.switchUnified")}
                </MenuItem>
                <MenuItem onClick={() => setHideWhitespace((v) => !v)}>
                  <CheckIcon className={cn(!hideWhitespace && "opacity-0")} />
                  {t("changes.ignoreWhitespace")}
                </MenuItem>
                <MenuItem onClick={() => setWrapLines((v) => !v)}>
                  <WrapTextIcon />
                  {wrapLines ? t("changes.disableWrap") : t("changes.enableWrap")}
                </MenuItem>
                {files.length > 0 && mode === "uncommitted" ? (
                  <>
                    <MenuSeparator />
                    <MenuItem className="text-destructive-foreground" onClick={() => setDiscardConfirm({ all: true })}>
                      <Trash2Icon />
                      {t("changes.discardAll")}
                    </MenuItem>
                  </>
                ) : null}
              </MenuPopup>
            </Menu>
            {activeKeys.length > 1 && view === "changes" ? (
              <Tip label={allExpanded ? t("changes.collapseAll") : t("changes.expandAll")}>
                <Button size="icon-xs" variant="ghost" onClick={toggleAll}>
                  {allExpanded ? <ChevronsDownUpIcon className="size-3.5" /> : <ChevronsUpDownIcon className="size-3.5" />}
                </Button>
              </Tip>
            ) : null}
            <Tip label={t("changes.refresh")}>
              <Button size="icon-xs" variant="ghost" disabled={!cwd || refreshing} onClick={refresh}>
                {refreshing ? <Spinner className="size-3.5" /> : <RefreshCwIcon className="size-3.5" />}
              </Button>
            </Tip>
          </div>
        </div>
      ) : null}

      {repo ? (
        <div className="flex shrink-0 flex-col border-b">
          <div className="flex items-center gap-0.5 overflow-x-auto px-2 text-xs [scrollbar-width:none]">
            {([
              { id: "changes", label: t("changes.tabChanges"), icon: FileDiffIcon },
              { id: "graph", label: t("changes.tabGraph"), icon: GitCommitHorizontalIcon },
              { id: "branches", label: t("changes.tabBranches"), icon: GitBranchIcon },
              { id: "pr", label: "PR", icon: GitPullRequestIcon },
            ] as const).map(({ id, label, icon: Icon }) => {
              const active = view === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setView(id)}
                  className={cn(
                    "inline-flex h-8 shrink-0 items-center gap-1.5 border-b-2 px-2 transition-colors",
                    active ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5 shrink-0" />
                  <span>{label}</span>
                  {id === "changes" && files.length > 0 && mode === "uncommitted" ? (
                    <span className="rounded bg-muted px-1 font-mono text-[10px] tabular-nums">{files.length}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
          {view === "changes" ? (
            <div className="flex items-center gap-1 border-t border-border/50 px-2 py-1 text-[11px]">
              {(["uncommitted", "all", "committed"] as GitDiffMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    setTurnId(null);
                    setMode(m);
                  }}
                  className={cn(
                    "rounded px-1.5 py-0.5 transition-colors",
                    mode === m ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {m === "uncommitted" ? t("changes.filterUncommitted") : m === "all" ? t("changes.filterAll") : t("changes.filterCommitted")}
                </button>
              ))}
              <button
                type="button"
                disabled={turns.length === 0 && !turnMode}
                onClick={() => setTurnId((current) => (current ? null : (turns[0]?.turnId ?? null)))}
                className={cn(
                  "ms-auto rounded px-1.5 py-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                  turnMode ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("changes.turnChanges")}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {view === "pr" ? (
        <PrPanel threadId={threadId} cwd={cwd} />
      ) : (
      <>
      <ThreadCwdContext value={openCwd}>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {!cwd ? (
            <p className="px-2 py-6 text-center text-sm text-muted-foreground">{t("changes.noFolder")}</p>
          ) : status === undefined && refreshing ? (
            <div className="flex justify-center py-10">
              <Spinner className="text-muted-foreground" />
            </div>
          ) : view === "graph" ? (
            selectedCommit ? (
              <div className="space-y-1">
                <button
                  type="button"
                  onClick={() => setSelectedCommit(null)}
                  className="mb-1 inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {t("changes.backToGraph")}
                </button>
                <div className="px-2 pb-1 text-xs font-medium">{selectedCommit.subject}</div>
                {selectedCommit.files.length === 0 ? (
                  <p className="px-2 py-6 text-center text-xs text-muted-foreground">{t("changes.noFileDiff")}</p>
                ) : (
                  selectedCommit.files.map((f) => renderFileRow(f, `c:${selectedCommit.compareHead ? "h:" : ""}${selectedCommit.sha}:${f.path}`, selectedCommit.sha, selectedCommit.compareHead))
                )}
              </div>
            ) : (
              <div className="space-y-1">
                <div className="relative px-1 pb-1">
                  <SearchIcon className="pointer-events-none absolute top-1.5 left-3 size-3.5 text-muted-foreground" />
                  <input
                    value={graphQuery}
                    placeholder={t("changes.filterGraphPlaceholder")}
                    onChange={(e) => setGraphQuery(e.target.value)}
                    className="h-7 w-full rounded-md border bg-muted/40 pl-7 pr-2 text-xs outline-none focus:border-ring"
                  />
                </div>
                <CommitGraph
                  disabled={acting || !cwd}
                  commits={
                    graphQuery.trim()
                      ? commits.filter((c) => {
                          const q = graphQuery.trim().toLowerCase();
                          return (
                            c.subject.toLowerCase().includes(q) ||
                            c.shortSha.toLowerCase().includes(q) ||
                            c.author.toLowerCase().includes(q) ||
                            c.refs.some((r) => r.toLowerCase().includes(q))
                          );
                        })
                      : commits
                  }
                  actions={{
                    onSelect: (c) => void openCommit(c),
                    onCompareHead: (c) => void openCommit(c, true),
                    onCheckout: (c) => {
                      if (cwd) void applyOp(client().request("workspace.gitCommitAction", { cwd, target: c.sha, action: "checkout" }));
                    },
                    onCreateBranch: (c) => setCommitRefDialog({ kind: "createBranch", target: c.sha, shortSha: c.shortSha, value: "" }),
                    onCreateTag: (c) => setCommitRefDialog({ kind: "createTag", target: c.sha, shortSha: c.shortSha, value: "" }),
                    onCherryPick: (c) => {
                      if (cwd) void applyOp(client().request("workspace.gitCommitAction", { cwd, target: c.sha, action: "cherryPick" }));
                    },
                    onRevert: (c) => {
                      if (cwd) void applyOp(client().request("workspace.gitCommitAction", { cwd, target: c.sha, action: "revert" }));
                    },
                    onReset: (c) => setResetDialog({ target: c.sha, shortSha: c.shortSha, subject: c.subject }),
                    onInteractiveRebase: (c) => {
                      if (cwd) actions.openNewTerminalTab(repo?.root ?? cwd, cwd, undefined, `git rebase -i ${c.shortSha}`);
                    },
                    onMerge: (_c, target) => {
                      if (cwd) void applyOp(client().request("workspace.gitMerge", { cwd, target }));
                    },
                    onRebase: (_c, target) => {
                      if (cwd) void applyOp(client().request("workspace.gitCommitAction", { cwd, target, action: "rebase" }));
                    },
                    onCopySha: (c) => void copyText(c.sha).then((ok) => ok && toast.success(t("changes.shaCopied"))),
                    onCopySubject: (c) => void copyText(c.subject).then((ok) => ok && toast.success(t("changes.subjectCopied"))),
                  }}
                />
              </div>
            )
          ) : view === "branches" ? (
            <div className="space-y-2">
              <div className="flex gap-1.5">
                <input
                  value={newBranchName}
                  placeholder={t("changes.newBranchPlaceholder")}
                  onChange={(e) => setNewBranchName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newBranchName.trim() && cwd) {
                      const b = newBranchName.trim();
                      setNewBranchName("");
                      setActing(true);
                      void client()
                        .request("workspace.switchBranch", { cwd, branch: b, create: true })
                        .then(() => {
                          toast.success(t("changes.createdSwitched", { branch: b }));
                          refresh();
                        })
                        .catch((err) => toast.error(errorMessage(err)))
                        .finally(() => setActing(false));
                    }
                  }}
                  className="h-7 min-w-0 flex-1 rounded-md border bg-background px-2 font-mono text-xs outline-none focus:border-ring"
                />
                <Button
                  size="xs"
                  disabled={acting || !newBranchName.trim() || !cwd}
                  onClick={() => {
                    const b = newBranchName.trim();
                    if (!b || !cwd) return;
                    setNewBranchName("");
                    setActing(true);
                    void client()
                      .request("workspace.switchBranch", { cwd, branch: b, create: true })
                      .then(() => {
                        toast.success(t("changes.createdSwitched", { branch: b }));
                        refresh();
                      })
                      .catch((err) => toast.error(errorMessage(err)))
                      .finally(() => setActing(false));
                  }}
                >
                  <GitBranchPlusIcon className="size-3.5" />
                  {t("pr.create")}
                </Button>
              </div>
              <div className="relative">
                <SearchIcon className="pointer-events-none absolute top-1.5 left-2 size-3.5 text-muted-foreground" />
                <input
                  value={branchQuery}
                  placeholder={t("changes.searchBranches")}
                  onChange={(e) => setBranchQuery(e.target.value)}
                  className="h-7 w-full rounded-md border bg-muted/40 pl-7 pr-2 text-xs outline-none focus:border-ring"
                />
              </div>
              <div className="space-y-0.5">
                {branches
                  .filter((b) => !branchQuery.trim() || b.toLowerCase().includes(branchQuery.trim().toLowerCase()))
                  .map((b) => {
                    const isCurrent = b === repo?.branch;
                    return (
                      <div
                        key={b}
                        className={cn(
                          "group/br flex h-8 items-center gap-1.5 rounded-md px-2 text-xs",
                          isCurrent ? "bg-accent/70 font-medium text-foreground" : "hover:bg-accent/50",
                        )}
                      >
                        <GitBranchIcon className={cn("size-3.5 shrink-0", isCurrent ? "text-primary" : "text-muted-foreground")} />
                        <button
                          type="button"
                          onClick={() => (!isCurrent ? void attemptSwitchBranch(b) : undefined)}
                          className="min-w-0 flex-1 truncate text-left font-mono"
                        >
                          {b}
                        </button>
                        {isCurrent ? (
                          <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] text-primary">{t("changes.current")}</span>
                        ) : (
                          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/br:opacity-100">
                            <Tip label={t("changes.mergeBranchTip", { branch: b })}>
                              <Button
                                size="icon-xs"
                                variant="ghost-muted"
                                disabled={acting || !cwd}
                                onClick={() => cwd && void applyOp(client().request("workspace.gitMerge", { cwd, target: b }))}
                              >
                                <GitMergeIcon className="size-3.5" />
                              </Button>
                            </Tip>
                            <Tip label={t("changes.deleteBranchTip", { branch: b })}>
                              <Button
                                size="icon-xs"
                                variant="ghost-muted"
                                disabled={acting || !cwd}
                                onClick={() => cwd && void applyOp(client().request("workspace.gitDeleteBranch", { cwd, branch: b }))}
                              >
                                <Trash2Icon className="size-3.5" />
                              </Button>
                            </Tip>
                          </div>
                        )}
                      </div>
                    );
                  })}
                {branches.length === 0 ? <p className="py-6 text-center text-xs text-muted-foreground">{t("changes.noLocalBranches")}</p> : null}
              </div>
            </div>
          ) : (
            <>
              {turnMode ? (
                selectedTurn ? (
                  <>
                    <div className="mb-1 px-2 pt-1 pb-1.5 text-xs text-muted-foreground">
                      <select
                        aria-label={t("changes.turnChanges")}
                        value={selectedTurn.turnId}
                        onChange={(event) => setTurnId(event.target.value)}
                        className="max-w-full rounded border bg-muted/40 px-1.5 py-0.5 text-xs outline-none focus:border-ring"
                      >
                        {turns.map((turn) => (
                          <option key={turn.turnId} value={turn.turnId}>
                            {turn.label ?? t("changes.turn", { n: turn.number })}
                          </option>
                        ))}
                      </select>
                    </div>
                    <EditedFilesList files={selectedTurn.files} threadId={threadId} open={open} setOpen={setOpen} prefix="t" />
                  </>
                ) : (
                  <p className="px-2 py-6 text-center text-sm text-muted-foreground">{t("changes.notRepoEmpty")}</p>
                )
              ) : null}
              {statusError ? <p className="px-2 pt-1 pb-1.5 text-xs wrap-anywhere text-destructive-foreground">{statusError}</p> : null}
              {conflictFiles.length > 0 ? (
                <div className="mx-1 mb-2 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs">
                  <span className="min-w-0 truncate text-destructive-foreground">
                    {t("changes.conflictDetected", { n: conflictFiles.length })}
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canMention}
                    onClick={handoffConflictResolution}
                    className="shrink-0"
                  >
                    <SparklesIcon className="size-3" />
                    {t("changes.resolveWithAi")}
                  </Button>
                </div>
              ) : null}
              {files.length > 0 ? (
                <div className="mb-1 flex items-center justify-between px-2 pt-1 pb-1.5 text-xs text-muted-foreground">
                  <span>{t("changes.workingTree", { n: files.length })}</span>
                  {mode === "uncommitted" && cwd ? (
                    <div className="flex gap-1">
                      <button type="button" className="hover:text-foreground" onClick={() => void applyOp(client().request("workspace.gitStage", { cwd, paths: null, all: true, unstage: false }))}>
                        {t("changes.stageAll")}
                      </button>
                      {(repo?.stagedCount ?? 0) > 0 ? (
                        <button type="button" className="hover:text-foreground" onClick={() => void applyOp(client().request("workspace.gitStage", { cwd, paths: null, all: true, unstage: true }))}>
                          {t("changes.unstageAll")}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {files.map((file) => renderFileRow(file, `g:${file.path}`))}
              {showEdited ? (
                <>
                  <div className="mb-1 px-2 pt-1 pb-1.5 text-xs text-muted-foreground">
                    {repo ? t("changes.cleanEdited") : t("changes.notRepo")}
                  </div>
                  <EditedFilesList files={edited} threadId={threadId} open={open} setOpen={setOpen} prefix="e" />
                </>
              ) : null}
              {files.length === 0 && !showEdited && !turnMode && !statusError ? (
                <p className="px-2 py-6 text-center text-sm text-muted-foreground">{repo ? t("changes.clean") : t("changes.notRepoEmpty")}</p>
              ) : null}
            </>
          )}
        </div>
      </ThreadCwdContext>

      {reviewComments.length > 0 ? (
        <div className="flex shrink-0 items-center justify-between border-t bg-accent/40 px-3 py-1.5 text-xs">
          <span>{t("changes.pendingReviews", { n: reviewComments.length })}</span>
          <Button size="xs" onClick={sendReviewFeedback}>
            <SendIcon className="size-3" />
            {t("changes.sendFeedback")}
          </Button>
        </div>
      ) : null}

      {repo && view === "changes" && mode === "uncommitted" && repo.dirty && cwd ? (
        <div className="shrink-0 space-y-2 border-t border-foreground/[0.07] bg-foreground/[0.02] p-2.5">
          <textarea
            rows={2}
            value={commitMsg}
            placeholder={t("changes.commitPlaceholder")}
            onChange={(e) => setCommitMsg(e.target.value)}
            className="w-full resize-none rounded-xl border border-foreground/[0.1] bg-popover/80 px-3 py-2 text-xs outline-none backdrop-blur-sm transition-[border-color,box-shadow] focus:border-ring focus:ring-3 focus:ring-ring/18"
          />
          <div className="flex items-center justify-between gap-1.5">
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={acting || generatingCommit || !repo.dirty}
              onClick={() => void generateCommitMessage()}
              title={t("changes.generateCommitTip")}
            >
              {generatingCommit ? <Spinner className="size-3" /> : <SparklesIcon className="size-3" />}
              {t("changes.generate")}
            </Button>
            <Button
              size="xs"
              disabled={acting || generatingCommit || !commitMsg.trim()}
              onClick={() => {
                const msg = commitMsg.trim();
                setCommitMsg("");
                void applyOp(client().request("workspace.gitCommit", { cwd, message: msg, stageAll: (repo.stagedCount ?? 0) === 0, amend: false }));
              }}
            >
              {acting ? <Spinner className="size-3" /> : null}
              Commit
            </Button>
          </div>
        </div>
      ) : null}
      </>
      )}

      <Dialog open={branchDialog.open} onOpenChange={(o) => !o && setBranchDialog({ open: false, target: "", dirtyPrompt: false })}>
        <DialogPopup>
          {branchDialog.dirtyPrompt ? (
            <>
              <DialogTitle>{t("changes.uncommittedTitle")}</DialogTitle>
              <DialogDescription>{t("changes.stashBeforeSwitch", { branch: branchDialog.target })}</DialogDescription>
              <div className="mt-4 flex justify-end gap-2">
                <Button size="sm" variant="outline" onClick={() => setBranchDialog({ open: false, target: "", dirtyPrompt: false })}>
                  {t("common.cancel")}
                </Button>
                <Button size="sm" disabled={acting} onClick={() => void attemptSwitchBranch(branchDialog.target, true)}>
                  {t("changes.stashAndSwitch")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <DialogTitle>{t("changes.switchBranch")}</DialogTitle>
              <div className="mt-2 max-h-64 space-y-0.5 overflow-y-auto">
                {branches.map((b) => (
                  <button
                    key={b}
                    type="button"
                    onClick={() => (b === repo?.branch ? setBranchDialog({ open: false, target: "", dirtyPrompt: false }) : void attemptSwitchBranch(b))}
                    className="flex h-8 w-full items-center justify-between rounded-md px-2 text-left font-mono text-xs hover:bg-accent"
                  >
                    <span className="truncate">{b}</span>
                    {b === repo?.branch ? <CheckIcon className="size-3.5 text-primary" /> : null}
                  </button>
                ))}
              </div>
            </>
          )}
        </DialogPopup>
      </Dialog>

      <Dialog open={renameDialog.open} onOpenChange={(o) => !o && setRenameDialog({ open: false, value: "" })}>
        <DialogPopup>
          <DialogTitle>{t("changes.renameBranch")}</DialogTitle>
          <input
            autoFocus
            value={renameDialog.value}
            onChange={(e) => setRenameDialog((cur) => ({ ...cur, value: e.target.value }))}
            className="mt-3 h-8 w-full rounded-md border bg-background px-2.5 font-mono text-xs outline-none focus:border-ring"
          />
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setRenameDialog({ open: false, value: "" })}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              disabled={acting || !renameDialog.value.trim() || !cwd}
              onClick={() => {
                const branch = renameDialog.value.trim();
                setRenameDialog({ open: false, value: "" });
                if (cwd) void applyOp(client().request("workspace.gitRenameBranch", { cwd, branch }));
              }}
            >
              {t("changes.confirm")}
            </Button>
          </div>
        </DialogPopup>
      </Dialog>

      <Dialog open={stashOpen} onOpenChange={setStashOpen}>
        <DialogPopup>
          <DialogTitle>{t("changes.stashManage")}</DialogTitle>
          <div className="mt-2 flex gap-1.5">
            <input
              value={stashMsg}
              placeholder={t("changes.stashPlaceholder")}
              onChange={(e) => setStashMsg(e.target.value)}
              className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2 text-xs outline-none focus:border-ring"
            />
            <Button
              size="xs"
              disabled={acting || !repo?.dirty || !cwd}
              onClick={() => {
                const message = stashMsg.trim() || null;
                setStashMsg("");
                if (cwd) void applyOp(client().request("workspace.gitStashSave", { cwd, message, includeUntracked: true })).then(() => setStashOpen(false));
              }}
            >
              {t("common.save")}
            </Button>
          </div>
          <div className="mt-3 max-h-56 space-y-1 overflow-y-auto">
            {stashes.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">{t("changes.noStashes")}</p>
            ) : (
              stashes.map((s) => (
                <div key={s.index} className="flex items-center justify-between gap-2 rounded border px-2 py-1.5 text-xs">
                  <span className="min-w-0 truncate">{s.message}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={acting || !cwd}
                    onClick={() => {
                      if (cwd) void applyOp(client().request("workspace.gitStashPop", { cwd, index: s.index })).then(() => setStashOpen(false));
                    }}
                  >
                    {t("changes.popStash")}
                  </Button>
                </div>
              ))
            )}
          </div>
        </DialogPopup>
      </Dialog>

      <Dialog open={!!discardConfirm} onOpenChange={(o) => !o && setDiscardConfirm(null)}>
        <DialogPopup>
          <DialogTitle>{t("files.discardTitle")}</DialogTitle>
          <DialogDescription>
            {discardConfirm?.all ? t("changes.discardAllBody") : t("changes.discardOneBody", { path: discardConfirm?.path ?? "" })}
          </DialogDescription>
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setDiscardConfirm(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => {
                const req = discardConfirm;
                setDiscardConfirm(null);
                if (cwd && req) void applyOp(client().request("workspace.gitDiscard", { cwd, path: req.path ?? null, all: !!req.all }));
              }}
            >
              {t("files.discardAction")}
            </Button>
          </div>
        </DialogPopup>
      </Dialog>

      <Dialog open={!!commitRefDialog} onOpenChange={(o) => !o && setCommitRefDialog(null)}>
        <DialogPopup>
          <DialogTitle>{commitRefDialog?.kind === "createTag" ? t("changes.createTagTitle") : t("changes.createBranchTitle")}</DialogTitle>
          <DialogDescription>{t("changes.basedOnCommit", { sha: commitRefDialog?.shortSha ?? "" })}</DialogDescription>
          <input
            autoFocus
            value={commitRefDialog?.value ?? ""}
            placeholder={commitRefDialog?.kind === "createTag" ? t("changes.tagPlaceholder") : t("changes.branchPlaceholder")}
            onChange={(e) => setCommitRefDialog((cur) => (cur ? { ...cur, value: e.target.value } : null))}
            onKeyDown={(e) => {
              if (e.key === "Enter" && commitRefDialog?.value.trim() && cwd) {
                const req = commitRefDialog;
                setCommitRefDialog(null);
                void applyOp(client().request("workspace.gitCommitAction", { cwd, target: req.target, action: req.kind, name: req.value.trim() }));
              }
            }}
            className="mt-3 h-8 w-full rounded-md border bg-background px-2.5 font-mono text-xs outline-none focus:border-ring"
          />
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setCommitRefDialog(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              disabled={acting || !commitRefDialog?.value.trim() || !cwd}
              onClick={() => {
                const req = commitRefDialog;
                setCommitRefDialog(null);
                if (cwd && req) {
                  void applyOp(client().request("workspace.gitCommitAction", { cwd, target: req.target, action: req.kind, name: req.value.trim() }));
                }
              }}
            >
              {t("pr.create")}
            </Button>
          </div>
        </DialogPopup>
      </Dialog>

      <Dialog open={!!resetDialog} onOpenChange={(o) => !o && setResetDialog(null)}>
        <DialogPopup>
          <DialogTitle>{t("changes.resetTitle", { sha: resetDialog?.shortSha ?? "" })}</DialogTitle>
          <DialogDescription className="truncate">{resetDialog?.subject}</DialogDescription>
          <div className="mt-3 space-y-2">
            {(
              [
                { action: "resetSoft", label: t("changes.resetSoft"), desc: t("changes.resetSoftDesc") },
                { action: "resetMixed", label: t("changes.resetMixed"), desc: t("changes.resetMixedDesc") },
                { action: "resetHard", label: t("changes.resetHard"), desc: t("changes.resetHardDesc") },
              ] as const
            ).map((opt) => (
              <button
                key={opt.action}
                type="button"
                disabled={acting || !cwd}
                onClick={() => {
                  const req = resetDialog;
                  setResetDialog(null);
                  if (cwd && req) {
                    void applyOp(client().request("workspace.gitCommitAction", { cwd, target: req.target, action: opt.action }));
                  }
                }}
                className={cn(
                  "flex w-full flex-col rounded-md border px-3 py-2 text-left text-xs transition-colors hover:bg-accent",
                  opt.action === "resetHard" && "border-destructive/40 text-destructive hover:bg-destructive/10",
                )}
              >
                <span className="font-medium">{opt.label}</span>
                <span className="text-[11px] text-muted-foreground">{opt.desc}</span>
              </button>
            ))}
          </div>
          <div className="mt-3 flex justify-end">
            <Button size="sm" variant="outline" onClick={() => setResetDialog(null)}>
              {t("common.cancel")}
            </Button>
          </div>
        </DialogPopup>
      </Dialog>

      <Dialog open={!!commentDraft} onOpenChange={(o) => !o && setCommentDraft(null)}>
        <DialogPopup>
          <DialogTitle>{t("changes.addReviewTitle")}</DialogTitle>
          <DialogDescription>
            {commentDraft?.path}:{commentDraft?.line}
          </DialogDescription>
          <textarea
            autoFocus
            rows={3}
            value={commentDraft?.text ?? ""}
            placeholder={t("changes.reviewPlaceholder")}
            onChange={(e) => setCommentDraft((cur) => (cur ? { ...cur, text: e.target.value } : null))}
            className="mt-2 w-full rounded-md border bg-background p-2 text-xs outline-none focus:border-ring"
          />
          <div className="mt-3 flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setCommentDraft(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              disabled={!commentDraft?.text.trim()}
              onClick={() => {
                if (commentDraft && commentDraft.text.trim()) {
                  setReviewComments((cur) => [
                    ...cur,
                    { id: `${Date.now()}-${Math.random()}`, path: commentDraft.path, line: commentDraft.line, text: commentDraft.text.trim() },
                  ]);
                }
                setCommentDraft(null);
              }}
            >
              {t("common.save")}
            </Button>
          </div>
        </DialogPopup>
      </Dialog>
    </>
  );
}
