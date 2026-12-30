import { beforeEach, expect, it, vi } from "vitest";

const request = vi.fn();
const api = { request, onEvent: () => undefined, onStatus: () => undefined, start: () => undefined };
vi.mock("~/api/client", () => ({ client: () => api, connection: () => api, isMock: false }));

vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  const listen = () => undefined;
  Object.assign(globalThis, {
    window: globalThis,
    addEventListener: listen,
    matchMedia: () => ({ matches: true, addEventListener: listen }),
    requestAnimationFrame: listen,
    localStorage: storage,
    sessionStorage: storage,
    CSS: { escape: (value: string) => value },
    location: { search: "", pathname: "/", hash: "", protocol: "http:", hostname: "localhost" },
    history: { state: null, replaceState: listen, pushState: listen },
    document: {
      addEventListener: listen,
      querySelector: () => ({ getBoundingClientRect: () => ({ width: 1200, height: 900 }) }),
      documentElement: { dataset: {}, classList: { toggle: listen }, style: { setProperty: listen, removeProperty: listen } },
    },
  });
});

const { actions, startSync, useStore } = await import("./store");
const { getTabGroups, savePrefs } = await import("./prefs");
const { listPanes } = await import("./splitLayout");

const summary = (id: string) => ({ id, agentId: "codex", cwd: "/work", title: id, status: "idle" }) as never;
const panes = () => {
  const layout = Object.values(useStore.getState().splitLayouts)[0];
  return layout ? listPanes(layout.root).map((pane) => ({ tabs: pane.tabs, active: pane.active, focused: pane.id === layout.focused })) : null;
};
const paneOf = (key: string) => listPanes(Object.values(useStore.getState().splitLayouts)[0]!.root).find((pane) => pane.tabs.includes(key))!.id;

startSync();

beforeEach(() => {
  request.mockReset().mockResolvedValue({});
  useStore.setState({ splitLayouts: {}, terminalTabs: {}, editorTabs: {}, threadsLoaded: true, threads: { "codex:a": summary("codex:a"), "codex:b": summary("codex:b") }, unreadCompleted: {} });
  savePrefs({ tabGroups: { "codex:a": { tabs: ["codex:a", "codex:b"] } } }, true);
  actions.navigate({ view: "thread", threadId: "codex:a" });
});

it("opens a new conversation beside the focused one and drops the pane when the draft closes", () => {
  actions.splitFocused("right");
  expect(panes()).toEqual([
    { tabs: ["codex:a", "codex:b"].map((id) => `thread:${id}`), active: "thread:codex:a", focused: false },
    { tabs: ["draft"], active: "draft", focused: true },
  ]);
  expect(useStore.getState().route).toMatchObject({ view: "new", projectPath: "/work", tabRoot: "codex:a" });
  expect(actions.closeSplitDraft()).toBe(true);
  expect(panes()).toBeNull();
});

it("follows the focused pane with the route", () => {
  actions.splitFocused("right");
  actions.moveTabToPane("thread:codex:b", paneOf("draft"));
  expect(useStore.getState().route).toEqual({ view: "thread", threadId: "codex:b" });
  actions.focusPane(paneOf("thread:codex:a"));
  expect(useStore.getState().route).toEqual({ view: "thread", threadId: "codex:a" });
  expect(panes()).toEqual([
    { tabs: ["thread:codex:a"], active: "thread:codex:a", focused: true },
    { tabs: ["thread:codex:b"], active: "thread:codex:b", focused: false },
  ]);
});

it("puts a started conversation where its draft was, also after another pane got the focus", async () => {
  actions.splitFocused("right");
  request.mockImplementation(async (method: string) => (method === "threads.start" ? { thread: summary("codex:new") } : {}));
  const started = actions.start("codex", "/work", [{ type: "text", text: "hi" }], {}, "codex:a");
  actions.focusPane(paneOf("thread:codex:a"));
  await started;
  expect(panes()![1]).toEqual({ tabs: ["thread:codex:new"], active: "thread:codex:new", focused: false });
  expect(useStore.getState().route).toEqual({ view: "thread", threadId: "codex:a" });
  expect(getTabGroups()["codex:a"]!.tabs).toContain("codex:new");
});

it("keeps a new terminal in its pane once its real id is known", () => {
  actions.splitFocused("down");
  actions.openNewTerminalTab("codex:a", "/work");
  const pending = useStore.getState().terminalTabs["codex:a"]![0]!.id;
  expect(panes()![1]).toEqual({ tabs: [`terminal:${pending}`], active: `terminal:${pending}`, focused: true });
  actions.focusPane(paneOf("thread:codex:a"));
  actions.resolveTerminalTab("codex:a", pending, { id: "t1", shell: "bash", backend: "pty", persistent: false });
  expect(panes()![1]).toEqual({ tabs: ["terminal:t1"], active: "terminal:t1", focused: false });
  actions.closeTerminalTab("codex:a", "t1");
  expect(panes()).toBeNull();
  expect(useStore.getState().route).toEqual({ view: "thread", threadId: "codex:a" });
});

it("does not cut a pane that is too small", () => {
  const original = document.querySelector;
  document.querySelector = (() => ({ getBoundingClientRect: () => ({ width: 500, height: 900 }) })) as never;
  actions.splitFocused("right");
  document.querySelector = original;
  expect(panes()).toBeNull();
  expect(useStore.getState().route).toEqual({ view: "thread", threadId: "codex:a" });
});

it("waits for the thread list before it changes saved panes", () => {
  actions.splitFocused("right");
  actions.moveTabToPane("thread:codex:b", paneOf("draft"));
  const saved = useStore.getState().splitLayouts;
  useStore.setState({ threadsLoaded: false });
  savePrefs({ tabGroups: {} }, true);
  expect(useStore.getState().splitLayouts).toBe(saved);
});
