import type { ServerEvent } from "~/api/types";
import { beforeEach, expect, it, vi } from "vitest";

const request = vi.fn();
const eventListeners: ((event: ServerEvent) => void)[] = [];
vi.mock("~/api/client", () => ({
  client: () => ({
    request,
    start: () => undefined,
    onEvent: (listener: (event: ServerEvent) => void) => {
      eventListeners.push(listener);
      return () => undefined;
    },
    onStatus: () => () => undefined,
  }),
  connection: () => ({}),
  isMock: false,
}));

vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  const listen = () => undefined;
  Object.assign(globalThis, {
    window: globalThis,
    addEventListener: listen,
    matchMedia: () => ({ matches: false, addEventListener: listen }),
    requestAnimationFrame: listen,
    localStorage: storage,
    sessionStorage: storage,
    location: { search: "", pathname: "/", hash: "", protocol: "http:", hostname: "localhost" },
    history: { state: null, replaceState: listen, pushState: listen },
    document: { addEventListener: listen, documentElement: { dataset: {}, classList: { toggle: listen }, style: { setProperty: listen, removeProperty: listen } } },
  });
});

const { actions, emptyDraft, newDraftKey, startSync, useStore } = await import("./store");
const { removeTeamPreset, saveTeamPreset, usePrefs } = await import("./prefs");

startSync();
const emit = (event: ServerEvent) => eventListeners.forEach((listener) => listener(event));

const single = { id: "claude:one", agentId: "claude", cwd: "/work", title: "one", status: "idle", live: true };
const team = { ...single, id: "team:t", agentId: "team" };
const member = (role: string) => ({ id: role, role, duty: "", agentId: "claude", options: {}, readOnly: false });
const setup = { members: [member("A"), member("B")], rules: "R", askEach: false };

beforeEach(() => {
  request.mockReset();
  useStore.setState({ route: { view: "empty" }, threads: {}, teams: {}, drafts: {}, outgoing: {} });
});

it("starts a team from the new-thread draft and opens it", async () => {
  const key = newDraftKey("/work");
  useStore.setState({ route: { view: "new", projectPath: "/work", agentId: null }, drafts: { [key]: { ...emptyDraft, text: "Plan it" } } });
  request.mockResolvedValue({ thread: team });
  await actions.sendDraft(key, async (content) => void (await actions.startTeam(setup, "/work", content)));
  expect(request).toHaveBeenCalledWith("teams.start", {
    team: setup,
    cwd: "/work",
    content: [{ type: "text", text: "Plan it" }],
    clientMessageId: expect.any(String),
  });
  expect(useStore.getState().route).toEqual({ view: "thread", threadId: team.id });
  expect(useStore.getState().drafts[key]).toBeUndefined();
});

it("puts a team in the place of the thread it continues, with its draft", async () => {
  useStore.setState({
    route: { view: "thread", threadId: single.id },
    threads: { [single.id]: single as never },
    drafts: { [single.id]: { ...emptyDraft, text: "next" } },
  });
  request.mockResolvedValue({ thread: team });
  await actions.createTeam(single.id, setup);
  const state = useStore.getState();
  expect(state.route).toEqual({ view: "thread", threadId: team.id });
  expect(state.drafts[single.id]).toBeUndefined();
  expect(state.drafts[team.id]!.text).toBe("next");
});

it("keeps saved combinations by name", () => {
  const members = setup.members.map(({ role, duty, agentId, options, readOnly }) => ({ role, duty, agentId, options, readOnly }));
  saveTeamPreset({ id: "p1", name: "Mine", members, askEach: false });
  saveTeamPreset({ id: "p2", name: "Mine", members, askEach: true });
  saveTeamPreset({ id: "p3", name: "One", members: members.slice(0, 1), askEach: true });
  expect(usePrefs.getState().teamPresets).toEqual([{ id: "p2", name: "Mine", members, askEach: true }]);
  removeTeamPreset("p2");
  expect(usePrefs.getState().teamPresets).toEqual([]);
});

it("moves the draft and the page to the kept member when the removal arrives first", async () => {
  const kept = { ...single, id: "claude:kept", title: "kept" };
  request.mockImplementation((method: string) => {
    if (method !== "teams.dissolve") return Promise.resolve({});
    return new Promise((resolve) => {
      queueMicrotask(() => {
        emit({ event: "threads.removed", data: { threadIds: [team.id] } });
        resolve({ thread: kept });
      });
    });
  });
  useStore.setState({
    route: { view: "thread", threadId: team.id },
    threads: { [team.id]: team as never },
    drafts: { [team.id]: { ...emptyDraft, text: "next" } },
  });
  await actions.dissolveTeam(team.id, "A");
  const state = useStore.getState();
  expect(state.route).toEqual({ view: "thread", threadId: kept.id });
  expect(state.drafts[team.id]).toBeUndefined();
  expect(state.drafts[kept.id]!.text).toBe("next");
});

it("leaves the draft and the page alone when the request fails", async () => {
  request.mockRejectedValue(new Error("refused"));
  useStore.setState({
    route: { view: "thread", threadId: team.id },
    threads: { [team.id]: team as never },
    drafts: { [team.id]: { ...emptyDraft, text: "next" } },
  });
  await expect(actions.dissolveTeam(team.id, "A")).rejects.toThrow("refused");
  const state = useStore.getState();
  expect(state.route).toEqual({ view: "thread", threadId: team.id });
  expect(state.drafts[team.id]!.text).toBe("next");
});
