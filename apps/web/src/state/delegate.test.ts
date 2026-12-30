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

const { actions, emptyDraft, shownOutgoing, useStore } = await import("./store");

const lead = { id: "claude:lead", agentId: "claude", cwd: "/work", title: "lead", status: "running", live: true };
const child = { ...lead, id: "codex:child", agentId: "codex", title: "child", parent: { threadId: lead.id, callId: null, confidence: "exact" } };
const deliver = async (content: never[]) => void (await actions.delegate(lead.id, "codex", content, { model: "m" }));

beforeEach(() => {
  request.mockReset();
  useStore.setState({
    route: { view: "thread", threadId: lead.id },
    threads: { [lead.id]: lead as never },
    drafts: { [lead.id]: { ...emptyDraft, text: "Review the branch" } },
    outgoing: {},
  });
});

it("starts the task for the open thread and leaves that conversation alone", async () => {
  let shown: unknown = "unset";
  request.mockImplementation(async (method: string) => {
    if (method === "threads.delegate") shown = shownOutgoing(useStore.getState(), lead.id);
    return method === "threads.delegate" ? { thread: child } : {};
  });
  await actions.sendDraft(lead.id, deliver as never);
  expect(request).toHaveBeenCalledWith("threads.delegate", {
    parentId: lead.id,
    agentId: "codex",
    content: [{ type: "text", text: "Review the branch" }],
    options: { model: "m" },
    clientMessageId: expect.any(String),
  });
  expect(shown).toBeNull();
  const state = useStore.getState();
  expect(state.route).toEqual({ view: "thread", threadId: lead.id });
  expect(state.threads[child.id]).toMatchObject({ parent: { threadId: lead.id } });
  expect(state.drafts[lead.id]).toBeUndefined();
});

it("gives the task back when the agent cannot start", async () => {
  request.mockRejectedValue(new Error("no agent"));
  await actions.sendDraft(lead.id, deliver as never);
  expect(useStore.getState().drafts[lead.id]!.text).toBe("Review the branch");
  expect(useStore.getState().threads[child.id]).toBeUndefined();
});

it("gives the task its own worktree and runs the project's setup there", async () => {
  const setup = { id: "s", name: "Install", command: "", autoRun: true };
  useStore.setState({ projects: [{ path: "/work", scripts: [setup, { ...setup, id: "dev", autoRun: false }] }] as never });
  request.mockImplementation(async (method: string) =>
    method === "threads.delegate" ? { thread: { ...child, cwd: "/worktrees/task" } } : { id: "term" });
  await actions.delegate(lead.id, "codex", [], {}, true);
  expect(request).toHaveBeenCalledWith("threads.delegate", expect.objectContaining({ worktree: true }));
  const terminals = request.mock.calls.filter(([method]) => method === "terminal.create");
  expect(terminals).toEqual([["terminal.create", expect.objectContaining({ cwd: "/worktrees/task", name: "Install" })]]);
});
