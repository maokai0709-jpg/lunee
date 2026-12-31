import { describe, expect, it } from "vitest";
import type { ThreadStatus } from "~/api/types";
import { hasUnseenFailure, isBusy, needsThreadAttention, rowStatusThread, threadAttention } from "./threadState";

const STATUSES: ThreadStatus[] = ["idle", "running", "awaiting_input", "error"];

describe("thread state", () => {
  it.each(
    STATUSES.flatMap((status) =>
      [null, "failure-1"].map((unseenFailureId) => ({
        status,
        unseenFailureId,
        busy: status === "running" || status === "awaiting_input",
        failure: status === "error" && unseenFailureId !== null,
      })),
    ),
  )("$status with unseen failure $unseenFailureId", ({ status, unseenFailureId, busy, failure }) => {
    const thread = { status, unseenFailureId, openQuestion: false, archived: false };
    expect(isBusy(thread)).toBe(busy);
    expect(hasUnseenFailure(thread)).toBe(failure);
    expect(needsThreadAttention(thread)).toBe(busy || failure);
  });

  it("forgets a failure once it has been seen", () => {
    expect(needsThreadAttention({ status: "error", unseenFailureId: null, openQuestion: false, archived: false })).toBe(false);
  });

  it("asks for an answer after the turn ended, without counting as busy", () => {
    const thread = { status: "idle" as const, unseenFailureId: null, openQuestion: true, archived: false };
    expect(threadAttention(thread)).toBe("input");
    expect(isBusy(thread)).toBe(false);
    expect(threadAttention({ ...thread, archived: true })).toBeNull();
    expect(threadAttention({ ...thread, status: "error", unseenFailureId: "failure-1" })).toBe("error");
    expect(threadAttention({ ...thread, status: "error" })).toBe("input");
    expect(threadAttention({ ...thread, status: "awaiting_input", archived: true })).toBe("input");
  });
});

describe("sidebar row state", () => {
  const thread = (id: string, status: ThreadStatus, unseenFailureId: string | null = null) => ({
    id,
    status,
    unseenFailureId,
    openQuestion: false,
    archived: false,
  });
  const shown = (...tabs: ReturnType<typeof thread>[]) =>
    rowStatusThread(tabs[0]!, tabs.map((tab) => tab.id), Object.fromEntries(tabs.map((tab) => [tab.id, tab]))).id;

  it("shows a tab that needs attention when the first tab does not", () => {
    expect(shown(thread("root", "idle"), thread("team", "running"))).toBe("team");
    expect(shown(thread("root", "idle"), thread("team", "awaiting_input"))).toBe("team");
    expect(shown(thread("root", "idle"), thread("team", "error", "failure-1"))).toBe("team");
  });

  it("prefers the first tab, then a running, a waiting and a failed one", () => {
    const failed = thread("failed", "error", "failure-1");
    const waiting = thread("waiting", "awaiting_input");
    const running = thread("running", "running");
    expect(shown(thread("root", "awaiting_input"), running)).toBe("root");
    expect(shown(thread("root", "idle"), failed, waiting, running)).toBe("running");
    expect(shown(thread("root", "idle"), failed, waiting)).toBe("waiting");
  });

  it("keeps the first tab when nothing needs attention or a tab is not loaded", () => {
    expect(shown(thread("root", "idle"), thread("other", "error"))).toBe("root");
    const root = thread("root", "idle");
    expect(rowStatusThread(root, ["root", "missing"], { root })).toBe(root);
    expect(rowStatusThread(root, [], {})).toBe(root);
  });
});
