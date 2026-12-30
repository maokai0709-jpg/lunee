import { beforeEach, expect, it, vi } from "vitest";

const request = vi.fn();
vi.mock("~/api/client", () => ({ client: () => ({ request }), connection: () => ({}), isMock: false }));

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

const { actions, emptyDraft, newDraftKey, useStore } = await import("./store");
const { removeTeamPreset, saveTeamPreset, usePrefs } = await import("./prefs");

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

it("hands work on with a visible message and keeps the draft", async () => {
  useStore.setState({ threads: { [team.id]: team as never }, drafts: { [team.id]: { ...emptyDraft, text: "mine" } } });
  request.mockResolvedValue({});
  await actions.sendText(team.id, "@B continue");
  expect(request).toHaveBeenCalledWith("threads.send", expect.objectContaining({ threadId: team.id, content: [{ type: "text", text: "@B continue" }] }));
  expect(useStore.getState().drafts[team.id]!.text).toBe("mine");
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
