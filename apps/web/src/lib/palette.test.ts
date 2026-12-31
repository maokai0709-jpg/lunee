import type { ThreadSummary } from "~/api/types";
import { describe, expect, it } from "vitest";
import { normalizePathKey } from "./format";
import { filterArchivedThreads, matchesWords } from "./palette";

let seq = 0;
function thread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  seq += 1;
  return {
    id: `agent:t${seq}`,
    agentId: "agent",
    nativeId: `t${seq}`,
    title: `Thread ${seq}`,
    preview: null,
    cwd: "/work/app",
    createdAt: null,
    updatedAt: 1000,
    source: "lunee",
    origin: null,
    status: "idle",
    live: false,
    resumable: true,
    parent: null,
    childCount: 0,
    model: null,
    archived: true,
    pinned: false,
    internal: false,
    unseenFailureId: null,
    openQuestion: false,
    autoDeny: false,
    ...overrides,
  };
}

function options(overrides: Partial<Parameters<typeof filterArchivedThreads>[1]> = {}) {
  return {
    query: "",
    showHidden: false,
    showInternal: false,
    hiddenProjectKeys: new Set<string>(),
    ...overrides,
  };
}

describe("matchesWords", () => {
  it("requires every word in any order, case-insensitively", () => {
    expect(matchesWords("LOGIN codex", "Codex: fix the login flow")).toBe(true);
    expect(matchesWords("login claude", "Codex: fix the login flow")).toBe(false);
    expect(matchesWords("  ", "anything")).toBe(true);
    expect(matchesWords("", "")).toBe(true);
  });
});

describe("filterArchivedThreads", () => {
  it("lists only archived threads and honors exclusions", () => {
    const archived = thread({ id: "a" });
    const active = thread({ id: "active", archived: false });
    const child = thread({ id: "child", parent: { threadId: "a", callId: null, confidence: "exact" } });
    const internal = thread({ id: "internal", internal: true });
    const stub = thread({ id: "stub", origin: "Codex desktop catalog (local)" });
    const exclude = (t: ThreadSummary) => !!t.origin?.startsWith("Codex desktop catalog (");

    expect(filterArchivedThreads([active, child, internal, stub, archived], options({ exclude })).map((t) => t.id)).toEqual(["a"]);
    expect(filterArchivedThreads([internal], options({ showInternal: true })).map((t) => t.id)).toEqual(["internal"]);
  });

  it("excludes child sessions and hidden projects unless showHidden is on", () => {
    const child = thread({ id: "child", parent: { threadId: "p", callId: null, confidence: "heuristic" } });
    const hidden = thread({ id: "hidden", cwd: "/work/secret/" });
    const normal = thread({ id: "normal", cwd: "/work/app" });
    const hiddenProjectKeys = new Set([normalizePathKey("/work/secret")]);

    expect(filterArchivedThreads([child, hidden, normal], options({ hiddenProjectKeys })).map((t) => t.id)).toEqual(["normal"]);
    expect(
      filterArchivedThreads([child, hidden, normal], options({ hiddenProjectKeys, showHidden: true }))
        .map((t) => t.id)
        .sort(),
    ).toEqual(["hidden", "normal"]);
  });

  it("sorts by updatedAt newest first without the eight-row recent cap", () => {
    const rows = Array.from({ length: 12 }, (_, i) => thread({ id: `t${i}`, updatedAt: 100 + i * 10 }));
    const reversed = [...rows].reverse();
    expect(filterArchivedThreads(reversed, options()).map((t) => t.updatedAt)).toEqual(rows.map((t) => t.updatedAt).reverse());
  });

  it("filters locally by title, agent and project labels with multi-word AND", () => {
    const labels: Record<string, string> = {
      one: "Codex workspace-app",
      two: "Claude Code other-project",
    };
    const rows = [
      thread({ id: "one", title: "Fix login redirect" }),
      thread({ id: "two", title: "Fix login redirect" }),
      thread({ id: "three", title: "Update docs" }),
    ];
    const base = options({ detailText: (t) => labels[t.id] ?? "" });

    expect(filterArchivedThreads(rows, { ...base, query: "codex login" }).map((t) => t.id)).toEqual(["one"]);
    expect(filterArchivedThreads(rows, { ...base, query: "workspace-app redirect" }).map((t) => t.id)).toEqual(["one"]);
    expect(filterArchivedThreads(rows, { ...base, query: "login" }).map((t) => t.id)).toEqual(["one", "two"]);
    expect(filterArchivedThreads(rows, { ...base, query: "codex claude" })).toEqual([]);
  });

  it("drops a thread from the result once it is unarchived", () => {
    const keep = thread({ id: "keep", updatedAt: 20 });
    const restore = thread({ id: "restore", updatedAt: 10 });
    const store: Record<string, ThreadSummary> = { [keep.id]: keep, [restore.id]: restore };
    expect(filterArchivedThreads(Object.values(store), options()).map((t) => t.id)).toEqual(["keep", "restore"]);

    store[restore.id] = { ...store[restore.id]!, archived: false };
    expect(filterArchivedThreads(Object.values(store), options()).map((t) => t.id)).toEqual(["keep"]);
  });
});
