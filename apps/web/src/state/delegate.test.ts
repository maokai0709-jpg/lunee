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

it("reads the last answer without the messages around it", async () => {
  const message = (type: string, text: string) => ({ type, text });
  request.mockResolvedValue({ items: [message("agent_message", "Early"), message("agent_message", " Two bugs. "), { type: "turn_end" }], hasMore: false });
  expect(await actions.lastAnswer(child.id)).toBe("Two bugs.");
  request.mockResolvedValue({ items: [{ type: "user_message", content: [] }], hasMore: false });
  expect(await actions.lastAnswer(child.id)).toBeNull();
});
