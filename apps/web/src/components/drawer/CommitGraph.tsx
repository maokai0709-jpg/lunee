import { useMemo } from "react";
import type { GitCommitInfo } from "~/api/types";
import { useT } from "~/i18n";
import { relativeTime } from "~/lib/format";
import { cn } from "~/lib/utils";
import { useNow } from "../hooks";

const LANE_COLORS = [
  "#7c3aed",
  "#2563eb",
  "#059669",
  "#d97706",
  "#dc2626",
  "#0891b2",
  "#db2777",
  "#4f46e5",
];

interface GraphRow {
  commit: GitCommitInfo;
  lane: number;
  maxLane: number;
  color: string;
  activeLanes: (string | null)[];
  nextLanes: (string | null)[];
  parentLanes: number[];
}

function layoutGraph(commits: GitCommitInfo[]): GraphRow[] {
  const active: (string | null)[] = [];
  const rows: GraphRow[] = [];

  for (const commit of commits) {
    const before = [...active];
    let lane = active.indexOf(commit.sha);
    if (lane === -1) {
      lane = active.indexOf(null);
      if (lane === -1) {
        lane = active.length;
        active.push(commit.sha);
      } else {
        active[lane] = commit.sha;
      }
    }
    const afterSlot = [...active];
    // Clear any duplicate pointers targeting this same commit.
    for (let i = 0; i < active.length; i += 1) {
      if (i !== lane && active[i] === commit.sha) active[i] = null;
    }

    const parentLanes: number[] = [];
    const parents = commit.parents ?? [];
    if (parents.length === 0) {
      active[lane] = null;
    } else {
      const firstParent = parents[0]!;
      const existingFirst = active.indexOf(firstParent);
      if (existingFirst !== -1 && existingFirst !== lane) {
        parentLanes.push(existingFirst);
        active[lane] = null;
      } else {
        active[lane] = firstParent;
        parentLanes.push(lane);
      }
      for (let p = 1; p < parents.length; p += 1) {
        const pSha = parents[p]!;
        let pLane = active.indexOf(pSha);
        if (pLane === -1) {
          pLane = active.indexOf(null);
          if (pLane === -1) {
            pLane = active.length;
            active.push(pSha);
          } else {
            active[pLane] = pSha;
          }
        }
        parentLanes.push(pLane);
      }
    }

    while (active.length > 0 && active[active.length - 1] === null) active.pop();
    const maxLane = Math.max(before.length, afterSlot.length, active.length, lane + 1);
    rows.push({
      commit,
      lane,
      maxLane,
      color: LANE_COLORS[lane % LANE_COLORS.length]!,
      activeLanes: before,
      nextLanes: [...active],
      parentLanes,
    });
  }
  return rows;
}

const ROW_H = 44;
const LANE_W = 14;
const PAD_X = 10;

export function CommitGraph({
  commits,
  onSelect,
}: {
  commits: GitCommitInfo[];
  onSelect: (commit: GitCommitInfo) => void;
}) {
  const t = useT();
  const now = useNow(60_000);
  const rows = useMemo(() => layoutGraph(commits), [commits]);
  const maxCols = useMemo(() => Math.min(8, Math.max(1, ...rows.map((r) => r.maxLane))), [rows]);
  const graphW = PAD_X * 2 + (maxCols - 1) * LANE_W;

  if (commits.length === 0) {
    return <p className="py-10 text-center text-xs text-muted-foreground">尚无提交</p>;
  }

  return (
    <div className="divide-y divide-border/40">
      {rows.map((row) => {
        const cx = PAD_X + Math.min(row.lane, maxCols - 1) * LANE_W;
        const cy = ROW_H / 2;
        return (
          <button
            key={row.commit.sha}
            type="button"
            onClick={() => onSelect(row.commit)}
            style={{ height: ROW_H }}
            className="flex w-full items-center gap-2 pe-2 text-left text-xs transition-colors hover:bg-accent/60"
          >
            <svg width={graphW} height={ROW_H} className="shrink-0" aria-hidden="true">
              {row.activeLanes.map((sha, i) => {
                if (!sha || i >= maxCols) return null;
                const x = PAD_X + i * LANE_W;
                const color = LANE_COLORS[i % LANE_COLORS.length]!;
                return <line key={`in-${i}`} x1={x} y1={0} x2={x} y2={cy} stroke={color} strokeWidth={1.75} />;
              })}
              {row.nextLanes.map((sha, i) => {
                if (!sha || i >= maxCols) return null;
                const x = PAD_X + i * LANE_W;
                const color = LANE_COLORS[i % LANE_COLORS.length]!;
                return <line key={`out-${i}`} x1={x} y1={cy} x2={x} y2={ROW_H} stroke={color} strokeWidth={1.75} />;
              })}
              {row.parentLanes.map((pLane, idx) => {
                if (pLane === row.lane || pLane >= maxCols) return null;
                const px = PAD_X + pLane * LANE_W;
                const color = LANE_COLORS[pLane % LANE_COLORS.length]!;
                return (
                  <path
                    key={`merge-${idx}`}
                    d={`M ${cx} ${cy} C ${cx} ${cy + 12}, ${px} ${ROW_H - 12}, ${px} ${ROW_H}`}
                    fill="none"
                    stroke={color}
                    strokeWidth={1.75}
                  />
                );
              })}
              <circle cx={cx} cy={cy} r={3.8} fill={row.color} stroke="var(--background)" strokeWidth={1.5} />
            </svg>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                {row.commit.refs.slice(0, 2).map((ref) => {
                  const isHead = ref.startsWith("HEAD");
                  const label = ref.replace(/^HEAD -> /, "");
                  return (
                    <span
                      key={ref}
                      className={cn(
                        "shrink-0 rounded px-1 py-0.5 font-mono text-[10px] leading-none",
                        isHead ? "bg-primary/15 font-semibold text-primary" : "bg-accent text-foreground/80",
                      )}
                    >
                      {label}
                    </span>
                  );
                })}
                <span className="min-w-0 truncate font-medium text-foreground">{row.commit.subject}</span>
              </div>
              <div className="mt-0.5 flex items-center gap-2 text-[10px] text-muted-foreground">
                <span className="font-mono">{row.commit.shortSha}</span>
                <span className="truncate">{row.commit.author}</span>
                <span className="ms-auto shrink-0 tabular-nums">{relativeTime(row.commit.ts, t, now)}</span>
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
