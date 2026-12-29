import {
  CloudIcon,
  CopyIcon,
  DiffIcon,
  FileTextIcon,
  GitBranchIcon,
  GitBranchPlusIcon,
  GitCommitHorizontalIcon,
  GitMergeIcon,
  MoreHorizontalIcon,
  RotateCcwIcon,
  TagIcon,
  Undo2Icon,
} from "lucide-react";
import { useMemo } from "react";
import type { GitCommitInfo } from "~/api/types";
import { useT } from "~/i18n";
import { relativeTime } from "~/lib/format";
import { cn } from "~/lib/utils";
import { useNow } from "../hooks";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/overlay";

const MAX_LANES = 10;
const ROW_H = 28;
const LANE_W = 14;
const PAD_X = 10;
const CORNER_R = 5;

const LANE_COLORS = [
  "var(--primary)",
  "var(--info)",
  "var(--success)",
  "var(--warning)",
  "color-mix(in srgb, var(--primary) 62%, var(--info))",
  "color-mix(in srgb, var(--info) 60%, var(--success))",
  "color-mix(in srgb, var(--warning) 65%, var(--primary))",
  "color-mix(in srgb, var(--destructive) 85%, var(--primary))",
  "color-mix(in srgb, var(--success) 60%, var(--warning))",
  "color-mix(in srgb, var(--info) 75%, var(--foreground))",
];

interface EdgeSegment {
  key: string;
  d: string;
  color: string;
}

interface GraphRow {
  commit: GitCommitInfo;
  lane: number;
  cols: number;
  color: string;
  isMerge: boolean;
  lines: { key: string; x1: number; y1: number; x2: number; y2: number; color: string }[];
  paths: EdgeSegment[];
}

interface LaneSlot {
  sha: string;
  colorIdx: number;
}

function pickColor(used: Set<number>, preferred: number): number {
  if (!used.has(preferred)) return preferred;
  for (let i = 0; i < LANE_COLORS.length; i += 1) {
    if (!used.has(i)) return i;
  }
  return preferred % LANE_COLORS.length;
}

function layoutGraph(commits: GitCommitInfo[]): { rows: GraphRow[]; overflowed: boolean } {
  const active: (LaneSlot | null)[] = [];
  const rows: GraphRow[] = [];
  let overflowed = false;
  let nextColor = 0;

  for (const commit of commits) {
    const cy = ROW_H / 2;
    const before = active.map((slot) => (slot ? { ...slot } : null));

    let lane = active.findIndex((s) => s?.sha === commit.sha);
    if (lane === -1) {
      lane = active.findIndex((s) => s === null);
      const usedColors = new Set(active.filter((s): s is LaneSlot => s !== null).map((s) => s.colorIdx));
      const colorIdx = pickColor(usedColors, nextColor % LANE_COLORS.length);
      nextColor = (nextColor + 1) % LANE_COLORS.length;
      if (lane === -1) {
        lane = active.length;
        active.push({ sha: commit.sha, colorIdx });
      } else {
        active[lane] = { sha: commit.sha, colorIdx };
      }
    }

    const nodeColorIdx = active[lane]!.colorIdx;
    const nodeColor = LANE_COLORS[nodeColorIdx % LANE_COLORS.length]!;

    // Collect any other incoming lanes that also converge on this commit.
    const incomingMergeLanes: { fromLane: number; color: string }[] = [];
    for (let i = 0; i < active.length; i += 1) {
      if (i !== lane && active[i]?.sha === commit.sha) {
        incomingMergeLanes.push({
          fromLane: i,
          color: LANE_COLORS[active[i]!.colorIdx % LANE_COLORS.length]!,
        });
        active[i] = null;
      }
    }

    const parents = commit.parents ?? [];
    const outgoingEdges: { toLane: number; color: string }[] = [];
    if (parents.length === 0) {
      active[lane] = null;
    } else {
      const firstParent = parents[0]!;
      const existingFirst = active.findIndex((s) => s?.sha === firstParent);
      if (existingFirst !== -1 && existingFirst !== lane) {
        outgoingEdges.push({ toLane: existingFirst, color: nodeColor });
        active[lane] = null;
      } else {
        active[lane] = { sha: firstParent, colorIdx: nodeColorIdx };
        outgoingEdges.push({ toLane: lane, color: nodeColor });
      }

      for (let p = 1; p < parents.length; p += 1) {
        const pSha = parents[p]!;
        const existing = active.findIndex((s) => s?.sha === pSha);
        if (existing !== -1) {
          outgoingEdges.push({
            toLane: existing,
            color: LANE_COLORS[active[existing]!.colorIdx % LANE_COLORS.length]!,
          });
        } else {
          let pLane = active.findIndex((s) => s === null);
          const usedColors = new Set(active.filter((s): s is LaneSlot => s !== null).map((s) => s.colorIdx));
          const pColorIdx = pickColor(usedColors, nextColor % LANE_COLORS.length);
          nextColor = (nextColor + 1) % LANE_COLORS.length;
          if (pLane === -1) {
            pLane = active.length;
            active.push({ sha: pSha, colorIdx: pColorIdx });
          } else {
            active[pLane] = { sha: pSha, colorIdx: pColorIdx };
          }
          outgoingEdges.push({
            toLane: pLane,
            color: LANE_COLORS[pColorIdx % LANE_COLORS.length]!,
          });
        }
      }
    }

    while (active.length > 0 && active[active.length - 1] === null) active.pop();
    const rawCols = Math.max(
      before.length,
      active.length,
      lane + 1,
      ...incomingMergeLanes.map((e) => e.fromLane + 1),
      ...outgoingEdges.map((e) => e.toLane + 1),
    );
    if (rawCols > MAX_LANES) overflowed = true;
    const cols = Math.min(MAX_LANES, Math.max(1, rawCols));

    const lines: GraphRow["lines"] = [];
    const paths: EdgeSegment[] = [];

    // Draw through-lanes and node incoming/outgoing vertical rails.
    for (let i = 0; i < cols; i += 1) {
      const hadBefore = before[i] !== null && before[i] !== undefined;
      const hasAfter = active[i] !== null && active[i] !== undefined;
      const x = PAD_X + i * LANE_W;
      if (i === lane) {
        if (hadBefore) {
          lines.push({
            key: `in-${i}`,
            x1: x,
            y1: 0,
            x2: x,
            y2: cy,
            color: LANE_COLORS[before[i]!.colorIdx % LANE_COLORS.length]!,
          });
        }
        if (hasAfter && outgoingEdges.some((e) => e.toLane === lane)) {
          lines.push({
            key: `out-${i}`,
            x1: x,
            y1: cy,
            x2: x,
            y2: ROW_H,
            color: LANE_COLORS[active[i]!.colorIdx % LANE_COLORS.length]!,
          });
        }
        continue;
      }
      const isConverging = incomingMergeLanes.some((e) => e.fromLane === i);
      if (hadBefore && hasAfter && !isConverging) {
        lines.push({
          key: `pass-${i}`,
          x1: x,
          y1: 0,
          x2: x,
          y2: ROW_H,
          color: LANE_COLORS[before[i]!.colorIdx % LANE_COLORS.length]!,
        });
      } else if (hasAfter && !hadBefore) {
        const isBranchSpawn = outgoingEdges.some((e) => e.toLane === i);
        if (!isBranchSpawn) {
          lines.push({
            key: `out-${i}`,
            x1: x,
            y1: cy,
            x2: x,
            y2: ROW_H,
            color: LANE_COLORS[active[i]!.colorIdx % LANE_COLORS.length]!,
          });
        }
      }
    }

    const cx = PAD_X + lane * LANE_W;
    if (lane < MAX_LANES) {
      for (const conv of incomingMergeLanes) {
        if (conv.fromLane >= MAX_LANES) continue;
        const fx = PAD_X + conv.fromLane * LANE_W;
        const dir = cx > fx ? 1 : -1;
        const r = Math.min(CORNER_R, Math.abs(cx - fx) / 2, cy);
        paths.push({
          key: `conv-${conv.fromLane}`,
          d: `M ${fx} 0 V ${cy - r} Q ${fx} ${cy} ${fx + dir * r} ${cy} H ${cx}`,
          color: conv.color,
        });
      }

      for (let idx = 0; idx < outgoingEdges.length; idx += 1) {
        const edge = outgoingEdges[idx]!;
        if (edge.toLane === lane || edge.toLane >= MAX_LANES) continue;
        const tx = PAD_X + edge.toLane * LANE_W;
        const dir = tx > cx ? 1 : -1;
        const r = Math.min(CORNER_R, Math.abs(tx - cx) / 2, ROW_H - cy);
        paths.push({
          key: `branch-${idx}-${edge.toLane}`,
          d: `M ${cx} ${cy} H ${tx - dir * r} Q ${tx} ${cy} ${tx} ${cy + r} V ${ROW_H}`,
          color: edge.color,
        });
      }
    }

    rows.push({
      commit,
      lane,
      cols,
      color: nodeColor,
      isMerge: parents.length > 1,
      lines,
      paths,
    });
  }

  return { rows, overflowed };
}

interface ParsedRef {
  raw: string;
  label: string;
  kind: "head" | "branch" | "remote" | "tag";
}

function parseRef(raw: string): ParsedRef {
  if (raw.startsWith("HEAD -> ")) {
    return { raw, label: raw.slice("HEAD -> ".length), kind: "head" };
  }
  if (raw === "HEAD") {
    return { raw, label: "HEAD", kind: "head" };
  }
  if (raw.startsWith("tag: ")) {
    return { raw, label: raw.slice("tag: ".length), kind: "tag" };
  }
  if (/^(origin|upstream|github|gitlab|remote)\//.test(raw) || raw.startsWith("refs/remotes/")) {
    return { raw, label: raw.replace(/^refs\/remotes\//, ""), kind: "remote" };
  }
  return { raw, label: raw, kind: "branch" };
}

export interface CommitGraphActions {
  onSelect: (commit: GitCommitInfo) => void;
  onCompareHead: (commit: GitCommitInfo) => void;
  onCheckout: (commit: GitCommitInfo) => void;
  onCreateBranch: (commit: GitCommitInfo) => void;
  onCreateTag: (commit: GitCommitInfo) => void;
  onCherryPick: (commit: GitCommitInfo) => void;
  onRevert: (commit: GitCommitInfo) => void;
  onReset: (commit: GitCommitInfo) => void;
  onInteractiveRebase: (commit: GitCommitInfo) => void;
  onMerge: (commit: GitCommitInfo, target: string) => void;
  onRebase: (commit: GitCommitInfo, target: string) => void;
  onCopySha: (commit: GitCommitInfo) => void;
  onCopySubject: (commit: GitCommitInfo) => void;
}

export function CommitGraph({
  commits,
  actions: graphActions,
  disabled,
}: {
  commits: GitCommitInfo[];
  actions: CommitGraphActions;
  disabled?: boolean;
}) {
  const t = useT();
  const now = useNow(60_000);
  const { rows, overflowed } = useMemo(() => layoutGraph(commits), [commits]);

  if (commits.length === 0) {
    return <p className="py-10 text-center text-xs text-muted-foreground">{t("git.noCommits")}</p>;
  }

  return (
    <div>
      {overflowed ? (
        <p className="border-b border-border/50 px-2 py-1 text-[11px] text-muted-foreground">
          {t("git.tooManyLanes", { n: MAX_LANES })}
        </p>
      ) : null}
      <div className="py-0.5">
        {rows.map((row) => {
          const graphW = PAD_X * 2 + (row.cols - 1) * LANE_W;
          const cx = PAD_X + row.lane * LANE_W;
          const cy = ROW_H / 2;
          const parsedRefs = row.commit.refs.map(parseRef);
          const primaryRef = parsedRefs[0];
          const extraRefCount = Math.max(0, parsedRefs.length - 1);
          const targetRef =
            parsedRefs.find((r) => r.kind === "branch" || r.kind === "remote")?.label ?? row.commit.sha;

          return (
            <div
              key={row.commit.sha}
              style={{ height: ROW_H }}
              className="group flex w-full items-center gap-1.5 pr-1 text-left text-xs transition-colors hover:bg-accent/60"
            >
              <button
                type="button"
                onClick={() => graphActions.onSelect(row.commit)}
                className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <svg width={graphW} height={ROW_H} className="shrink-0" aria-hidden="true">
                  {row.lines.map((l) => (
                    <line
                      key={l.key}
                      x1={l.x1}
                      y1={l.y1}
                      x2={l.x2}
                      y2={l.y2}
                      stroke={l.color}
                      strokeWidth={1.75}
                      strokeLinecap="round"
                    />
                  ))}
                  {row.paths.map((p) => (
                    <path
                      key={p.key}
                      d={p.d}
                      fill="none"
                      stroke={p.color}
                      strokeWidth={1.75}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  ))}
                  {row.lane < MAX_LANES ? (
                    row.isMerge ? (
                      <>
                        <circle
                          cx={cx}
                          cy={cy}
                          r={4.8}
                          fill="var(--background)"
                          stroke={row.color}
                          strokeWidth={1.75}
                        />
                        <circle cx={cx} cy={cy} r={1.9} fill={row.color} />
                      </>
                    ) : (
                      <circle
                        cx={cx}
                        cy={cy}
                        r={3.2}
                        fill={row.color}
                        stroke="var(--background)"
                        strokeWidth={1}
                      />
                    )
                  ) : null}
                </svg>

                {primaryRef ? (
                  <span
                    title={parsedRefs.map((r) => r.label).join(", ")}
                    style={{
                      backgroundColor: row.color,
                      color: row.color === "var(--primary)" ? "var(--primary-foreground)" : undefined,
                    }}
                    className="inline-flex h-[18px] max-w-[140px] shrink-0 items-center gap-1 rounded-full px-1.5 text-[10px] font-medium leading-none text-white"
                  >
                    {primaryRef.kind === "remote" ? (
                      <CloudIcon className="size-2.5 shrink-0" />
                    ) : primaryRef.kind === "tag" ? (
                      <TagIcon className="size-2.5 shrink-0" />
                    ) : (
                      <GitBranchIcon className="size-2.5 shrink-0" />
                    )}
                    <span className="truncate">{primaryRef.label}</span>
                  </span>
                ) : null}

                {extraRefCount > 0 ? (
                  <span
                    title={parsedRefs.slice(1).map((r) => r.label).join(", ")}
                    className="inline-flex h-[18px] shrink-0 items-center rounded-full bg-muted px-1.5 text-[10px] font-medium leading-none text-muted-foreground tabular-nums"
                  >
                    +{extraRefCount}
                  </span>
                ) : null}

                <span
                  title={`${row.commit.shortSha} · ${row.commit.author}\n${row.commit.subject}`}
                  className={cn(
                    "min-w-0 flex-1 truncate leading-none text-foreground",
                    row.isMerge && "text-foreground/90",
                  )}
                >
                  {row.commit.subject}
                </span>
              </button>

              <span className="shrink-0 whitespace-nowrap text-[10px] text-muted-foreground tabular-nums">
                {relativeTime(row.commit.ts, t, now)}
              </span>

              <Menu>
                <MenuTrigger
                  aria-label={t("git.commitActions")}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <MoreHorizontalIcon className="size-3.5" />
                </MenuTrigger>
                <MenuPopup align="end" className="w-52">
                  <MenuItem disabled={disabled} onClick={() => graphActions.onCheckout(row.commit)}>
                    <GitCommitHorizontalIcon className="size-3.5" />
                    <span>{t("git.checkoutDetached")}</span>
                  </MenuItem>
                  <MenuItem disabled={disabled} onClick={() => graphActions.onCreateBranch(row.commit)}>
                    <GitBranchPlusIcon className="size-3.5" />
                    <span>{t("git.createBranchHere")}</span>
                  </MenuItem>
                  <MenuItem disabled={disabled} onClick={() => graphActions.onCreateTag(row.commit)}>
                    <TagIcon className="size-3.5" />
                    <span>{t("git.createTagHere")}</span>
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem disabled={disabled} onClick={() => graphActions.onCherryPick(row.commit)}>
                    <GitCommitHorizontalIcon className="size-3.5" />
                    <span>{t("git.cherryPick")}</span>
                  </MenuItem>
                  <MenuItem disabled={disabled} onClick={() => graphActions.onRevert(row.commit)}>
                    <Undo2Icon className="size-3.5" />
                    <span>{t("git.revert")}</span>
                  </MenuItem>
                  <MenuItem disabled={disabled} onClick={() => graphActions.onReset(row.commit)}>
                    <RotateCcwIcon className="size-3.5" />
                    <span>{t("git.resetBranchHere")}</span>
                  </MenuItem>
                  <MenuItem disabled={disabled} onClick={() => graphActions.onInteractiveRebase(row.commit)}>
                    <GitBranchIcon className="size-3.5" />
                    <span>{t("git.interactiveRebase")}</span>
                  </MenuItem>
                  <MenuItem disabled={disabled} onClick={() => graphActions.onMerge(row.commit, targetRef)}>
                    <GitMergeIcon className="size-3.5" />
                    <span className="truncate">{t("git.mergeIntoCurrent")}</span>
                  </MenuItem>
                  <MenuItem disabled={disabled} onClick={() => graphActions.onRebase(row.commit, targetRef)}>
                    <GitBranchIcon className="size-3.5" />
                    <span className="truncate">{t("git.rebaseCurrentOnto")}</span>
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem onClick={() => graphActions.onCompareHead(row.commit)}>
                    <DiffIcon className="size-3.5" />
                    <span>{t("git.compareWithHead")}</span>
                  </MenuItem>
                  <MenuItem onClick={() => graphActions.onSelect(row.commit)}>
                    <FileTextIcon className="size-3.5" />
                    <span>{t("git.select")}</span>
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem onClick={() => graphActions.onCopySha(row.commit)}>
                    <CopyIcon className="size-3.5" />
                    <span>{t("git.copySha")}</span>
                  </MenuItem>
                  <MenuItem onClick={() => graphActions.onCopySubject(row.commit)}>
                    <FileTextIcon className="size-3.5" />
                    <span>{t("git.copySubject")}</span>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            </div>
          );
        })}
      </div>
    </div>
  );
}
