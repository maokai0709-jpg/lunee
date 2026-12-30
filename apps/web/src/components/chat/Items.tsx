import {
  BotIcon,
  BrainIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  ClockIcon,
  CopyIcon,
  FileIcon,
  FilePenIcon,
  FileTextIcon,
  FolderInputIcon,
  GitForkIcon,
  GlobeIcon,
  HistoryIcon,
  InfoIcon,
  ListTodoIcon,
  PencilIcon,
  PlugIcon,
  SearchIcon,
  ShieldQuestionIcon,
  SquareTerminalIcon,
  Trash2Icon,
  TriangleAlertIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import type { ConfigOption, Item, ItemOf, ToolKind } from "~/api/types";
import { htmlLangTag, type Translate, useLang, useT } from "~/i18n";
import { basename, clockTime, formatCostUsd, formatCountdown, formatCredits, formatDuration, formatTokens, fullDateTime } from "~/lib/format";
import { splitTeamText } from "~/lib/team";
import { cn, copyText } from "~/lib/utils";
import { actions, useStore } from "~/state/store";
import { AgentIcon } from "../AgentIcon";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger, Tip } from "../ui/overlay";
import { Kbd, Spinner } from "../ui/primitives";
import { detectApprovalRisks } from "./approvalRisk";
import { ChildOutcome, exitCodeOf } from "./ChildOutcome";
import { Markdown } from "./Markdown";
import { recordedLabel } from "./optionChoices";
import { QuestionCard, useQuestionTitle } from "./QuestionCard";
import { useUnobservedBefore } from "./threadContext";
import { useFindReveal } from "./threadFind";
import { diffStats } from "./diffLines";
import { DiffBlock, JsonBlock, TerminalBlock, TextBlock } from "./ToolDetails";
import { WorkLogDetails, WorkLogRow } from "./WorkLog";
import { omittedBody, subagentActivity, subagentItems } from "./subagent";
import { ToolBodyLoader } from "./toolBody";
import type { TurnMeta } from "./turnMeta";

const toolIcons: Record<ToolKind, typeof WrenchIcon> = {
  read: FileTextIcon,
  edit: FilePenIcon,
  delete: Trash2Icon,
  move: FolderInputIcon,
  search: SearchIcon,
  execute: SquareTerminalIcon,
  think: BrainIcon,
  fetch: GlobeIcon,
  agent: BotIcon,
  mcp: PlugIcon,
  other: WrenchIcon,
};

function Timestamp({ ts }: { ts: number | null }) {
  const lang = useLang();
  if (!ts) return null;
  return (
    <span className="hidden shrink-0 text-2xs tabular-nums text-muted-foreground/70 opacity-0 transition-opacity group-hover/timeline-row:opacity-100 sm:inline">
      {clockTime(ts, false, htmlLangTag(lang))}
    </span>
  );
}

const COLLAPSE_HEIGHT_PX = 176;

function CollapsibleUserText({ itemId, text }: { itemId: string; text: string }) {
  const t = useT();
  const innerRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useFindReveal((id) => id === itemId, () => setExpanded(true));

  /** Collapsing pulls the later conversation up, so the button stays where the reader clicked it. */
  const toggle = (event: MouseEvent<HTMLElement>) => {
    const button = event.currentTarget;
    const scroller = button.closest<HTMLElement>("[data-timeline-scroller]");
    const top = button.getBoundingClientRect().top;
    flushSync(() => setExpanded(!expanded));
    if (scroller && expanded) scroller.scrollTop += button.getBoundingClientRect().top - top;
  };

  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const measure = () => setOverflowing(el.scrollHeight > COLLAPSE_HEIGHT_PX + 12);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);

  return (
    <>
      <div
        className={cn(
          overflowing &&
            !expanded &&
            // Clip, not hidden: nothing can scroll a clipped box to show its middle.
            "max-h-44 overflow-clip [mask-image:linear-gradient(to_bottom,black_calc(100%-1.75rem),transparent)]",
        )}
      >
        <div ref={innerRef} data-find-text className="chat-prose whitespace-pre-wrap break-words text-sm leading-relaxed">
          {text}
        </div>
      </div>
      {overflowing ? (
        <Button
          size="xs"
          variant="ghost-muted"
          aria-expanded={expanded}
          className="mt-1 -ms-1.5 h-6 text-xs"
          onClick={toggle}
        >
          {expanded ? t("item.showLess") : t("item.showFull")}
        </Button>
      ) : null}
    </>
  );
}

export const UserMessage = memo(function UserMessage({
  item,
  onEdit,
  editLabel,
  onRewindFiles,
  recipient,
}: {
  item: ItemOf<"user_message">;
  /** The member of a multi-agent session the message went to. */
  recipient?: string;
  onEdit?: () => void;
  editLabel?: string;
  onRewindFiles?: () => void;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const editText = editLabel ?? t("history.rollback");
  const rawText = item.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  const handoff = parseHandoffBlock(rawText);
  const said = splitTeamText(handoff ? handoff.rest : rawText);
  const { text } = said;
  const handedOver = said.from !== null;
  const handoffTo = recipient ?? /^@([^\s]+)/.exec(text)?.[1] ?? "";
  const [showHandoffContext, setShowHandoffContext] = useState(false);
  const [showTeamContext, setShowTeamContext] = useState(false);
  const [showHandoff, setShowHandoff] = useState(false);
  const images = item.content.filter((block) => block.type === "image");
  const files = item.content.filter((block) => block.type === "file");
  return (
    <div className="group flex flex-col items-end gap-1">
      {handoff ? (
        <div className="mb-2 w-full" data-handoff-divider>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <div className="h-px flex-1 bg-border/60" />
            <span className="shrink-0">
              {t("thread.switchedFrom", { from: handoff.from, to: handoff.to })}
            </span>
            <button
              type="button"
              onClick={() => setShowHandoffContext((v) => !v)}
              className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {t("thread.showContext")}
            </button>
            <div className="h-px flex-1 bg-border/60" />
          </div>
          {showHandoffContext ? (
            <pre className="mt-1.5 max-h-48 overflow-auto rounded-lg border border-border/60 bg-muted/40 p-2.5 text-[11px] whitespace-pre-wrap text-muted-foreground">
              {handoff.body}
            </pre>
          ) : null}
        </div>
      ) : null}
      {said.from ? (
        <div className="my-1 w-full" data-handoff-divider>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <div className="h-px flex-1 bg-border/60" />
            <button
              type="button"
              aria-expanded={showHandoff}
              onClick={() => setShowHandoff((v) => !v)}
              className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground"
            >
              {t("team.handedOver", { from: said.from, to: handoffTo })}
            </button>
            <div className="h-px flex-1 bg-border/60" />
          </div>
          {showHandoff ? (
            <div className="mt-1.5 w-full rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-sm text-foreground">
              <Markdown text={text} />
              {said.context ? (
                <>
                  <p className="mt-2 text-[11px] font-medium text-muted-foreground">{t("team.rulesTitle")}</p>
                  <pre className="mt-1 max-h-64 w-full overflow-auto rounded-lg border border-border/60 bg-muted/40 p-2.5 text-[11px] whitespace-pre-wrap text-muted-foreground">
                    {said.context}
                  </pre>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : recipient ? (
        <p className="pe-1 text-xs text-muted-foreground">{t("team.sendTo", { role: recipient })}</p>
      ) : null}
      {images.length > 0 ? (
        <div className="flex max-w-[80%] flex-wrap justify-end gap-1.5">
          {images.map((image, index) => {
            if (image.type !== "image") return null;
            const uri = image.uri && /^(?:https?:|blob:|data:image\/)/i.test(image.uri) ? image.uri : undefined;
            const src = image.data ? `data:${image.mimeType};base64,${image.data}` : uri;
            if (!src) return null;
            return (
              <button
                key={index}
                type="button"
                aria-label={t("image.expand")}
                onClick={() => actions.openLightbox({ src, alt: t("item.image") })}
                className="cursor-zoom-in rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <img alt={t("item.image")} src={src} className="max-h-40 max-w-56 rounded-xl border object-cover" />
              </button>
            );
          })}
        </div>
      ) : null}
      {!handedOver && (text || files.length > 0) ? (
        <div className="min-w-0 max-w-[80%] rounded-[20px] rounded-br-[6px] border border-white/50 bg-message/92 px-4 py-2.5 text-message-foreground shadow-[inset_0_1px_0_rgb(255_255_255/55%),0_4px_14px_-6px_rgb(24_32_62/14%)] backdrop-blur-sm dark:border-white/[0.1] dark:shadow-[inset_0_1px_0_rgb(255_255_255/10%),0_6px_18px_-6px_rgb(0_0_0/52%)]">
          {text ? <CollapsibleUserText itemId={item.id} text={text} /> : null}
          {files.length > 0 ? (
            <div className={cn("flex flex-wrap gap-1.5", text && "mt-2")}>
              {files.map((file, index) =>
                file.type === "file" ? (
                  <span key={index} title={file.path} className="inline-flex max-w-full items-center gap-1 rounded-md bg-background/60 px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                    <FileIcon className="size-3 shrink-0" />
                    <span className="truncate">{file.name || basename(file.path) || file.path}</span>
                  </span>
                ) : null,
              )}
            </div>
          ) : null}
        </div>
      ) : null}
      {!handedOver && said.context && showTeamContext ? (
        <pre className="max-h-64 w-full overflow-auto rounded-lg border border-border/60 bg-muted/40 p-2.5 text-[11px] whitespace-pre-wrap text-muted-foreground">
          {said.context}
        </pre>
      ) : null}
      {!handedOver && said.context ? (
        <button
          type="button"
          aria-expanded={showTeamContext}
          onClick={() => setShowTeamContext((v) => !v)}
          className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("team.rulesTitle")}
        </button>
      ) : null}
      {!handedOver ? (
        <div className="flex items-center gap-1.5 pe-1 text-xs tabular-nums text-muted-foreground opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
        <span>{clockTime(item.ts)}</span>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          className="size-5"
          aria-label={t("common.copy")}
          onClick={() => {
            void copyText(text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            });
          }}
        >
          {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
        </Button>
        {onRewindFiles ? (
          <Tip label={t("history.rewindFiles")}>
            <Button size="icon-xs" variant="ghost-muted" className="size-5" aria-label={t("history.rewindFiles")} onClick={onRewindFiles}>
              <HistoryIcon className="size-3" />
            </Button>
          </Tip>
        ) : null}
        {onEdit ? (
          <Tip label={editText}>
            <Button size="icon-xs" variant="ghost-muted" className="size-5" aria-label={editText} onClick={onEdit}>
              <PencilIcon className="size-3" />
            </Button>
          </Tip>
        ) : null}
        </div>
      ) : null}
    </div>
  );
});

export const AgentMessage = memo(function AgentMessage({ item }: { item: ItemOf<"agent_message"> }) {
  // A streaming reply is parsed again on each delta; deferring lets React skip stale text when busy.
  const text = useDeferredValue(item.text);
  return (
    <div data-find-text data-quote-source className="min-w-0 px-0.5 text-sm leading-relaxed text-foreground">
      {text ? <Markdown text={text} agentMessage streaming={item.streaming || text !== item.text} /> : null}
    </div>
  );
});

/** While thinking streams, the newest heading (or sentence) shows progress; afterwards the start. */
function reasoningPreview(text: string, streaming: boolean) {
  const flat = (value: string) => value.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  if (!streaming) return flat(text);
  const heading = [...text.matchAll(/^[ \t]*\*\*(.+?)\*\*[ \t]*$/gm)].at(-1)?.[1];
  if (heading) return flat(heading);
  const paragraph = text.split(/\n\s*\n/).map(flat).filter(Boolean).at(-1) ?? "";
  let start = 0;
  let previous = 0;
  for (let index = 0; index < paragraph.length - 1; index += 1) {
    const char = paragraph[index]!;
    if ("。！？".includes(char) || (".!?".includes(char) && paragraph[index + 1] === " ")) {
      previous = start;
      start = index + 1;
    }
  }
  const last = paragraph.slice(start).trim();
  return start > 0 && last.length < 12 ? paragraph.slice(previous).trim() : last;
}

export const Reasoning = memo(function Reasoning({ item }: { item: ItemOf<"reasoning"> }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const detailsRef = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const preview = reasoningPreview(item.text, item.streaming);
  useLayoutEffect(() => {
    const details = detailsRef.current;
    if (details && item.streaming && following.current) details.scrollTop = details.scrollHeight;
  }, [item.text, item.streaming, open]);
  return (
    <WorkLogRow
      icon={<BrainIcon className="size-4" />}
      expanded={open && !!preview}
      onToggle={
        preview
          ? () => {
              following.current = true;
              setOpen(!open);
            }
          : undefined
      }
      label={
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className={cn("shrink-0 text-foreground/80", item.streaming && "live-tool-shine")}>
            {item.streaming ? t("item.thinking") : t("item.thought")}
          </span>
          {!open && preview ? <span className="min-w-0 truncate text-muted-foreground">{preview}</span> : null}
        </span>
      }
      trailing={<Timestamp ts={item.ts} />}
    >
      {open && preview ? (
        <WorkLogDetails
          ref={detailsRef}
          onScroll={(event) => {
            const details = event.currentTarget;
            following.current = details.scrollHeight - details.scrollTop - details.clientHeight < 24;
          }}
          className="max-h-96 overflow-auto text-sm text-muted-foreground"
        >
          <Markdown text={item.text} />
        </WorkLogDetails>
      ) : null}
    </WorkLogRow>
  );
});

const SHELL_WRAPPER =
  /^"?(?:[^"]*[\\/])?(?:pwsh|powershell|bash|sh|zsh|cmd)(?:\.exe)?"?\s+(?:-(?:NoProfile|NoLogo|NonInteractive)\s+)*(?:-Command|-c|-lc|\/c)\s+([\s\S]+)$/i;

/** Agents often run commands through a shell wrapper; show the command the user cares about. */
export function unwrapShell(command: string) {
  const match = SHELL_WRAPPER.exec(command.trim());
  if (!match) return command;
  const inner = match[1]!.trim();
  const quote = inner[0];
  return (quote === '"' || quote === "'") && inner.endsWith(quote) && inner.length > 1 ? inner.slice(1, -1) : inner;
}

function toolTitle(item: ItemOf<"tool_call">) {
  if (item.kind === "execute") {
    const lines = unwrapShell(item.title).split("\n").filter((line) => line.trim());
    return lines.length > 1 ? `${lines[0]} …` : (lines[0] ?? item.title);
  }
  const paths = item.content.flatMap((block) =>
    block.type === "diff" ? [block.path] : block.type === "omitted" ? block.files.map((file) => file.path) : [],
  );
  if (item.kind === "edit" && paths.length > 0 && !/[./\\]/.test(item.title)) {
    const names = paths.map((path) => path.split(/[\\/]/).at(-1) ?? path);
    return `${item.title} · ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` +${names.length - 3}` : ""}`;
  }
  return item.title;
}

function toolSummary(item: ItemOf<"tool_call">) {
  const stats = diffStats(item.content);
  if (stats.additions + stats.deletions === 0) return null;
  return (
    <span className="shrink-0 font-mono text-xs tabular-nums">
      <span className="text-diff-addition-foreground">+{stats.additions}</span>{" "}
      <span className="text-diff-deletion-foreground">−{stats.deletions}</span>
    </span>
  );
}

export const ToolCallRow = memo(function ToolCallRow({ item, threadId }: { item: ItemOf<"tool_call">; threadId: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const Icon = toolIcons[item.kind] ?? WrenchIcon;
  const unobservedBefore = useUnobservedBefore();
  const running = item.status === "in_progress" && item.ordinal > unobservedBefore;
  const failed = item.status === "failed";
  const exitCode = failed ? exitCodeOf(item) : null;
  const steps = useMemo(() => subagentItems(item), [item]);
  const activity = steps && !open && running ? subagentActivity(steps) : "";
  const omitted = !!omittedBody(item);
  const expandable = item.content.length > 0 || item.input !== null || item.output !== null;
  return (
    <div>
      <WorkLogRow
        icon={running ? <Spinner className="size-3.5" /> : <Icon className={cn("size-4", failed && "text-error")} />}
        expanded={open}
        onToggle={expandable ? () => setOpen(!open) : undefined}
        label={
          <span title={item.title} className={cn(failed ? "text-destructive-foreground" : "text-secondary-label", running && "live-tool-shine")}>
            {steps ? <span className="me-1.5 font-medium text-foreground/80">{t("item.subagent")}</span> : null}
            {toolTitle(item)}
            {activity ? <span className="ms-1.5 text-muted-foreground">{activity}</span> : null}
          </span>
        }
        trailing={
          <>
            {toolSummary(item)}
            {item.status === "pending" ? <span className="shrink-0 text-xs text-warning-foreground">{t("item.pending")}</span> : null}
            {item.status === "cancelled" ? <span className="shrink-0 text-xs text-muted-foreground">{t("item.stop.cancelled")}</span> : null}
            {exitCode !== null ? <span className="shrink-0 text-xs tabular-nums text-error-foreground">{t("item.exitCode", { code: exitCode })}</span> : null}
            {failed ? <XIcon className="size-3 shrink-0 text-error" aria-label={t("item.failed")} /> : null}
            <Timestamp ts={item.ts} />
          </>
        }
      >
        {open ? (
          <WorkLogDetails>
            {omitted ? <ToolBodyLoader threadId={threadId} itemIds={[item.id]} /> : null}
            {steps?.length ? <SubagentSteps steps={steps} threadId={threadId} /> : null}
            {(steps?.length && !failed ? [] : item.content).map((block, index) => {
              switch (block.type) {
                case "terminal":
                  return <TerminalBlock key={index} command={block.command && unwrapShell(block.command)} output={block.output} exitCode={block.exitCode} running={running} />;
                case "diff":
                  return <DiffBlock key={index} block={block} />;
                case "text":
                  return <TextBlock key={index} text={block.text} />;
                case "image": {
                  const src = `data:${block.mimeType};base64,${block.data}`;
                  return (
                    <button
                      key={index}
                      type="button"
                      aria-label={t("image.expand")}
                      onClick={() => actions.openLightbox({ src, alt: t("item.image") })}
                      className="self-start cursor-zoom-in rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <img alt="" src={src} className="max-h-64 max-w-full rounded-lg border" />
                    </button>
                  );
                }
              }
            })}
            {item.input !== null || item.output !== null ? (
              showRaw ? (
                <>
                  {item.input !== null ? <JsonBlock label={`${t("item.input")}${item.name ? ` · ${item.name}` : ""}`} value={item.input} /> : null}
                  {item.output !== null ? <JsonBlock label={t("item.output")} value={item.output} /> : null}
                </>
              ) : (
                <button type="button" onClick={() => setShowRaw(true)} className="self-start text-xs text-muted-foreground hover:text-foreground hover:underline">
                  {t("item.raw")} ({item.name ?? item.kind})
                </button>
              )
            ) : null}
          </WorkLogDetails>
        ) : null}
      </WorkLogRow>
      {item.childThreadIds.map((childId) => (
        <ChildSessionCapsule key={childId} threadId={childId} call={item} callRunning={running} />
      ))}
    </div>
  );
});

function SubagentSteps({ steps: latest, threadId }: { steps: Item[]; threadId: string }) {
  const steps = useDeferredValue(latest);
  const ref = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (following.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [steps]);
  return (
    <div
      ref={ref}
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        following.current = scrollHeight - scrollTop - clientHeight < 24;
      }}
      className="max-h-96 overflow-auto border-s ps-2"
    >
      {steps.map((step) => {
        switch (step.type) {
          case "agent_message":
            return (
              <div key={step.id} className="px-0.5 py-1 text-sm">
                <Markdown text={step.text} />
              </div>
            );
          case "reasoning":
            return <Reasoning key={step.id} item={step} />;
          case "tool_call":
            return <ToolCallRow key={step.id} item={step} threadId={threadId} />;
          case "notice":
            return <NoticeRow key={step.id} item={step} />;
          default:
            return null;
        }
      })}
    </div>
  );
}

function ChildSessionCapsule({ threadId, call, callRunning }: { threadId: string; call: ItemOf<"tool_call">; callRunning: boolean }) {
  const t = useT();
  const summary = useStore((s) => s.threads[threadId] ?? s.open[threadId]?.summary);
  const agentId = summary?.agentId ?? threadId.split(":")[0]!;
  const agent = useStore((s) => s.agents.find((a) => a.id === agentId));
  const active = useStore((s) => s.rightDrawer?.kind === "child" && s.rightDrawer.threadId === threadId);
  return (
    <button
      type="button"
      data-child-capsule={threadId}
      aria-pressed={active}
      onClick={() => actions.openChildDrawer(threadId)}
      className={cn(
        "group/capsule my-1 ms-7 flex w-[calc(100%-1.75rem)] min-w-0 cursor-pointer items-center gap-2 rounded-xl border border-foreground/[0.09] bg-card/72 px-3 py-2 text-left text-sm shadow-[inset_0_1px_0_rgb(255_255_255/45%),0_4px_14px_-8px_rgb(22_30_58/12%)] backdrop-blur-sm transition-colors hover:bg-accent/70 dark:border-white/[0.09] dark:bg-card/68 dark:shadow-[inset_0_1px_0_rgb(255_255_255/7%),0_6px_18px_-10px_rgb(0_0_0/52%)]",
        active && "border-ring/50 bg-accent/70 ring-1 ring-ring/25",
      )}
    >
      <AgentIcon agentId={agentId} className="size-4 shrink-0" />
      <span className="shrink-0 font-medium">{t("item.delegatedTo", { agent: agent?.name ?? agentId })}</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground">{summary?.title}</span>
      <ChildOutcome child={summary} call={call} callRunning={callRunning} />
      <span className="shrink-0 text-xs text-muted-foreground group-hover/capsule:text-foreground">{t("item.inspect")}</span>
    </button>
  );
}

export const PlanCard = memo(function PlanCard({ item }: { item: ItemOf<"plan"> }) {
  const t = useT();
  const done = item.entries.filter((entry) => entry.status === "completed").length;
  return (
    <div className="rounded-2xl border border-foreground/[0.09] bg-card/72 px-3.5 py-3 shadow-[inset_0_1px_0_rgb(255_255_255/45%),0_6px_18px_-10px_rgb(22_30_58/14%)] backdrop-blur-sm dark:border-white/[0.09] dark:bg-card/68 dark:shadow-[inset_0_1px_0_rgb(255_255_255/7%),0_8px_22px_-12px_rgb(0_0_0/55%)]">
      <div className="mb-2 flex items-center gap-2 text-sm">
        <ListTodoIcon className="size-4 text-info-foreground" />
        <span className="font-semibold">{t("item.plan")}</span>
        <span className="rounded-full bg-info/12 px-2 py-0.5 text-[11px] font-medium tabular-nums text-info-foreground">{t("item.planProgress", { done, total: item.entries.length })}</span>
      </div>
      <ol className="flex flex-col gap-1">
        {item.entries.map((entry, index) => (
          <li key={index} className="flex items-start gap-2 text-sm leading-relaxed">
            {entry.status === "completed" ? (
              <CircleCheckIcon className="mt-1 size-3.5 shrink-0 text-success" />
            ) : entry.status === "in_progress" ? (
              <CircleDotIcon className="mt-1 size-3.5 shrink-0 text-info" />
            ) : (
              <CircleDashedIcon className="mt-1 size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className={cn(entry.status === "completed" ? "text-muted-foreground line-through decoration-muted-foreground/40" : entry.status === "in_progress" ? "font-medium" : "text-foreground/80")}>
              {entry.content}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
});

function resolutionLabel(item: ItemOf<"request">, t: Translate) {
  const resolution = item.resolution;
  if (!resolution) return null;
  if (resolution.type === "cancelled") return t("request.cancelled");
  if (resolution.type === "timed_out") return t("request.timedOut");
  if (resolution.type === "answered") {
    const answers = Object.values(resolution.answers).flat().join(", ");
    return answers ? `${t("request.answered")}: ${answers}` : t("request.answered");
  }
  const option = item.body.type === "permission" ? item.body.options.find((o) => o.id === resolution.optionId) : null;
  return t("request.chosen", { label: option?.label ?? resolution.optionId });
}

function useCountdown(expiresAt: number | null | undefined) {
  const [remainingMs, setRemainingMs] = useState<number | null>(() => (expiresAt != null ? Math.max(0, expiresAt - Date.now()) : null));
  useEffect(() => {
    if (expiresAt == null) {
      setRemainingMs(null);
      return;
    }
    const tick = () => {
      const next = Math.max(0, expiresAt - Date.now());
      setRemainingMs(next);
      return next;
    };
    if (tick() <= 0) return;
    const timer = window.setInterval(() => {
      if (tick() <= 0) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);
  return remainingMs;
}

export const RequestItem = memo(function RequestItem({ item, threadId }: { item: ItemOf<"request">; threadId: string }) {
  const t = useT();
  const questionTitle = useQuestionTitle(item, threadId);
  const agentId = useStore((s) => (s.open[threadId]?.summary ?? s.threads[threadId])?.agentId);
  const remainingMs = useCountdown(item.resolution ? null : item.expiresAt);
  if (item.resolution) {
    const rejected =
      item.resolution.type === "cancelled" ||
      item.resolution.type === "timed_out" ||
      (item.resolution.type === "selected" &&
        item.body.type === "permission" &&
        item.body.options.find((o) => o.id === (item.resolution as { optionId: string }).optionId)?.kind.startsWith("reject"));
    return (
      <WorkLogRow
        icon={<ShieldQuestionIcon className="size-4" />}
        label={
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="min-w-0 truncate">{item.body.type === "questions" ? questionTitle : item.title}</span>
            <span className={cn("shrink-0", rejected ? "text-destructive-foreground" : "text-foreground")}>{resolutionLabel(item, t)}</span>
          </span>
        }
        trailing={<Timestamp ts={item.ts} />}
      />
    );
  }
  const body = item.body;
  if (body.type === "questions") {
    return <QuestionCard item={item} questions={body.questions} threadId={threadId} />;
  }
  const primary = body.options.findIndex((option) => option.kind === "allow_once");
  const select = (optionId: string) => void actions.respond(threadId, item.requestId, { type: "selected", optionId });
  const risks = detectApprovalRisks(item.title, item.detail);
  const highRisk = risks.length > 0;
  const singleLineCmd = Boolean(item.detail && !item.detail.includes("\n") && item.detail.trim().length > 0);
  return (
    <div className="overflow-hidden rounded-2xl border border-foreground/[0.09] bg-card/86 p-4 shadow-[inset_0_1px_0_rgb(255_255_255/32%),0_10px_28px_-14px_rgb(20_26_48/18%)] backdrop-blur-md dark:border-white/[0.1] dark:bg-card/88 dark:shadow-[inset_0_1px_0_rgb(255_255_255/8%),0_14px_34px_-14px_rgb(0_0_0/68%)]">
      <div className="flex items-center gap-2.5">
        {agentId ? (
          <AgentIcon agentId={agentId} className="size-4.5 shrink-0" />
        ) : highRisk ? (
          <TriangleAlertIcon className="size-4 shrink-0 text-warning-foreground" />
        ) : (
          <ShieldQuestionIcon className="size-4 shrink-0 text-warning-foreground" />
        )}
        <div className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{item.title}</div>
        <div className="flex shrink-0 items-center gap-1.5">
          {remainingMs != null ? (
            <span className="rounded-md bg-foreground/[0.06] px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground dark:bg-white/[0.08]">
              {formatCountdown(remainingMs)}
            </span>
          ) : null}
          {highRisk ? (
            <span
              className="inline-flex items-center rounded-md bg-warning/16 px-2 py-0.5 text-[11px] font-medium text-warning-foreground"
              title={risks.map((kind) => t(`request.risk.${kind}`)).join(" · ")}
            >
              {t(`request.risk.${risks[0]!}`)}
            </span>
          ) : null}
        </div>
      </div>
      {item.detail ? (
        <pre className="mt-3 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-foreground/[0.06] bg-background/55 px-3.5 py-2.5 font-mono text-xs text-foreground/92 dark:border-white/[0.06] dark:bg-black/28">
          {singleLineCmd ? <span className="me-2 select-none text-muted-foreground">$</span> : null}
          {item.detail}
        </pre>
      ) : null}
      <div
        className="group/options mt-3.5 flex flex-wrap items-center gap-2"
        onKeyDown={(event) => {
          if (event.defaultPrevented || event.repeat || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.metaKey || event.ctrlKey || event.altKey || !/^[1-9]$/.test(event.key)) return;
          const option = body.options[Number(event.key) - 1];
          if (!option) return;
          event.preventDefault();
          event.stopPropagation();
          select(option.id);
        }}
      >
        {body.options.map((option, index) => {
          const isPrimary = index === primary;
          const isDenyOnce = option.kind === "reject_once";
          return (
            <Button
              key={option.id}
              size="sm"
              variant={isPrimary ? "default" : "outline"}
              className={cn(
                "rounded-full px-4 font-medium",
                isPrimary
                  ? "border-transparent bg-foreground text-background shadow-xs hover:bg-foreground/90"
                  : "border-foreground/[0.15] bg-transparent text-foreground/90 hover:bg-foreground/[0.06] dark:border-white/[0.16] dark:hover:bg-white/[0.08]",
              )}
              aria-keyshortcuts={index < 9 ? String(index + 1) : undefined}
              onClick={() => select(option.id)}
            >
              {option.label}
              {isPrimary ? (
                <span aria-hidden className="-me-0.5 text-xs opacity-65">↵</span>
              ) : isDenyOnce ? (
                <Kbd className="-me-1 h-4 min-w-4 border-foreground/15 bg-foreground/[0.06] px-1 text-[10px] text-muted-foreground dark:border-white/15 dark:bg-white/[0.08]">Esc</Kbd>
              ) : index < 9 ? (
                <Kbd className="-me-1 hidden h-4 min-w-4 bg-current/12 px-1 text-[10px] text-current group-focus-within/options:sm:inline-flex">{index + 1}</Kbd>
              ) : null}
            </Button>
          );
        })}
      </div>
    </div>
  );
});

export const NoticeRow = memo(function NoticeRow({ item }: { item: ItemOf<"notice"> }) {
  const Icon = item.level === "error" ? CircleAlertIcon : item.level === "warning" ? TriangleAlertIcon : InfoIcon;
  return (
    <WorkLogRow
      icon={<Icon className={cn("size-4", item.level === "error" ? "text-error" : item.level === "warning" ? "text-warning" : "text-info")} />}
      label={
        <span className={cn(item.level === "error" ? "text-error-foreground" : item.level === "warning" ? "text-warning-foreground" : "text-secondary-label")}>
          {item.text}
        </span>
      }
      trailing={<Timestamp ts={item.ts} />}
    />
  );
});

function CopyAnswerButton({ answerText }: { answerText: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <Tip label={copied ? t("common.copied") : t("item.copyAnswer")}>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={t("item.copyAnswer")}
        onClick={() => {
          void copyText(answerText).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          });
        }}
      >
        {copied ? <CheckIcon className="size-3.5 text-success" /> : <CopyIcon className="size-3.5" />}
      </Button>
    </Tip>
  );
}

/** Copy for an answer whose native history recorded no turn end. */
export const AnswerFooter = memo(function AnswerFooter({ answerText }: { answerText: string }) {
  return (
    <div className="group/turn-footer flex items-center gap-2 px-0.5 pt-0.5 text-[11px] text-muted-foreground/75">
      <div className="flex items-center gap-0.5 opacity-60 transition-opacity hover:opacity-100 focus-within:opacity-100 group-hover/turn-footer:opacity-100 pointer-coarse:opacity-100">
        <CopyAnswerButton answerText={answerText} />
      </div>
    </div>
  );
});

export const TurnEnd = memo(function TurnEnd({
  item,
  turn,
  options,
  answerText,
  isLast,
  onFork,
  forkLabel,
}: {
  item: ItemOf<"turn_end">;
  turn?: TurnMeta;
  options?: ConfigOption[];
  answerText?: string;
  isLast?: boolean;
  onFork?: () => void;
  forkLabel?: string;
}) {
  const t = useT();
  const forkText = forkLabel ?? t("item.forkFromHere");
  const stopLabel = item.stopReason !== "end_turn" ? t(`item.stop.${item.stopReason}`) : null;
  const duration = item.durationMs != null ? t("item.turnEnd", { duration: formatDuration(item.durationMs) }) : null;
  const tokens =
    item.usage && (item.usage.input != null || item.usage.output != null)
      ? t("item.turnTokens", { input: formatTokens(item.usage.input), output: formatTokens(item.usage.output) })
      : null;
  const charge =
    item.usage?.credits != null && item.usage.credits > 0
      ? t("item.turnCredits", { credits: formatCredits(item.usage.credits) })
      : item.usage?.costUsd != null && item.usage.costUsd > 0
        ? formatCostUsd(item.usage.costUsd)
        : null;
  const { model, effort, thinkingMs } = item.run ?? {};
  const setup = [
    model && recordedLabel(options?.find((option) => option.category === "model"), model, t),
    effort && recordedLabel(options?.find((option) => option.category === "thought_level"), effort, t),
  ].filter(Boolean).join(" · ");
  const startedText = turn?.startedAt != null ? fullDateTime(turn.startedAt) : null;
  const started = startedText ? t("item.turnStarted", { time: startedText }) : null;
  const details = [
    [started, duration && t("item.turnTook", { duration })].filter(Boolean).join(" · "),
    thinkingMs ? t("item.turnThinking", { duration: formatDuration(Math.max(1000, thinkingMs)) }) : "",
    [tokens, charge].filter(Boolean).join(" · "),
  ].filter(Boolean);
  const hasCopy = !!answerText?.trim();
  if (!stopLabel && !setup && !duration && !tokens && !charge && !hasCopy && !onFork && !startedText) return null;

  const meta = [turn?.changed ? setup : "", duration ?? tokens ?? "", charge ?? ""].filter(Boolean).join(" · ") || setup;
  return (
    <div className="group/turn-footer flex items-center gap-2 px-0.5 pt-0.5 text-[11px] tabular-nums text-muted-foreground/75">
      {stopLabel ? (
        <span className={cn("font-medium", item.stopReason === "error" ? "text-error-foreground" : "text-warning-foreground")}>
          {stopLabel}
        </span>
      ) : null}
      {hasCopy || onFork ? (
        <div
          className={cn(
            "flex items-center gap-0.5 transition-opacity hover:opacity-100 focus-within:opacity-100 group-hover/turn-footer:opacity-100 pointer-coarse:opacity-100",
            isLast ? "opacity-75" : "opacity-60",
          )}
        >
          {hasCopy ? <CopyAnswerButton answerText={answerText!} /> : null}
          {onFork ? (
            <Tip label={forkText}>
              <Button size="icon-xs" variant="ghost-muted" aria-label={forkText} onClick={onFork}>
                <GitForkIcon className="size-3.5" />
              </Button>
            </Tip>
          ) : null}
        </div>
      ) : null}
      {meta ? (
        <Popover>
          <PopoverTrigger
            openOnHover
            delay={200}
            aria-label={`${t("item.turnDetails")}: ${meta}`}
            className="cursor-pointer select-none rounded-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-popup-open:text-foreground pointer-coarse:-my-2 pointer-coarse:py-2"
          >
            {meta}
          </PopoverTrigger>
          <PopoverPopup side="top" className="gap-0.5 px-3 py-2 text-xs tabular-nums text-muted-foreground">
            {setup ? <span className="font-medium text-foreground">{setup}</span> : null}
            {details.map((line) => <span key={line}>{line}</span>)}
          </PopoverPopup>
        </Popover>
      ) : null}
      {startedText ? (
        <span className="ml-auto inline-flex shrink-0 select-none items-center gap-1">
          <ClockIcon className="size-3 shrink-0" />
          <span>{startedText}</span>
        </span>
      ) : null}
    </div>
  );
});

function parseHandoffBlock(raw: string): { from: string; to: string; body: string; rest: string } | null {
  const match = /^\s*<chat-history-summary\b([^>]*)>([\s\S]*?)<\/chat-history-summary>\s*/.exec(raw);
  if (!match) return null;
  const attrs = match[1] ?? "";
  const from = /\bfrom="([^"]*)"/.exec(attrs)?.[1] ?? "Agent";
  const to = /\bto="([^"]*)"/.exec(attrs)?.[1] ?? "Agent";
  return {
    from,
    to,
    body: (match[2] ?? "").trim(),
    rest: raw.slice(match[0].length),
  };
}
