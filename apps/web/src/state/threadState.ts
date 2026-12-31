import type { ThreadSummary } from "~/api/types";

type Status = Pick<ThreadSummary, "status" | "unseenFailureId">;
type Attention = Status & Pick<ThreadSummary, "openQuestion" | "archived">;

const BUSY = new Set<ThreadSummary["status"]>(["running", "awaiting_input"]);

/** The agent is working, or is waiting for the user to answer it. */
export function isBusy(thread: Pick<ThreadSummary, "status">) {
  return BUSY.has(thread.status);
}

export function hasUnseenFailure(thread: Status) {
  return thread.status === "error" && !!thread.unseenFailureId;
}

/** Why the sidebar should draw the user's eye to a thread, if it should. A question the agent did
 * not wait on still needs its answer after the turn ends, unless the user put the thread away. */
export function threadAttention(thread: Attention): "input" | "error" | "running" | null {
  if (thread.status === "awaiting_input") return "input";
  if (hasUnseenFailure(thread)) return "error";
  if (thread.status === "running") return "running";
  return thread.openQuestion && !thread.archived ? "input" : null;
}

export function needsThreadAttention(thread: Attention) {
  return threadAttention(thread) !== null;
}

/** The thread whose state a sidebar row shows: its own when it needs attention, else the tab of
 * its group that does. */
export function rowStatusThread<T extends Attention>(thread: T, tabIds: string[], threads: Record<string, T | undefined>): T {
  if (needsThreadAttention(thread)) return thread;
  const tabs = tabIds.flatMap((id) => threads[id] ?? []);
  return (
    tabs.find((tab) => tab.status === "running") ??
    tabs.find((tab) => tab.status === "awaiting_input") ??
    tabs.find(hasUnseenFailure) ??
    thread
  );
}
