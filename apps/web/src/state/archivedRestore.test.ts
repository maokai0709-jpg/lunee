import type { ThreadSummary } from "~/api/types";
import { beforeEach, expect, it, vi } from "vitest";
import { filterArchivedThreads } from "~/lib/palette";

const request = vi.fn();
const api = { request };
vi.mock("~/api/client", () => ({ client: () => api, connection: () => api, isMock: false }));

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
    document: {
      addEventListener: listen,
      querySelector: () => null,
      documentElement: { dataset: {}, classList: { toggle: listen }, style: { setProperty: listen, removeProperty: listen } },
    },
  });
});

// Dynamic import so the mocked DOM globals above exist before store.ts evaluates.
const { actions, useStore } = await import("./store");

const archivedThread: ThreadSummary = {
  id: "agent:old",
  agentId: "agent",
  nativeId: "old",
  title: "Old session",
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
};

function visibleArchivedIds() {
  return filterArchivedThreads(Object.values(useStore.getState().threads), {
    query: "",
    showHidden: false,
    showInternal: false,
    hiddenProjectKeys: new Set(),
  }).map((thread) => thread.id);
}

beforeEach(() => {
  request.mockReset();
  useStore.setState({ threads: { [archivedThread.id]: archivedThread }, open: {}, threadsLoaded: true });
});

it("removes a thread from the archived list after unarchive succeeds", async () => {
  request.mockResolvedValueOnce({ thread: { ...archivedThread, archived: false } });
  expect(visibleArchivedIds()).toEqual([archivedThread.id]);

  expect(await actions.updateThread(archivedThread.id, { archived: false })).toBe(true);
  expect(request).toHaveBeenCalledWith("threads.update", { threadId: archivedThread.id, archived: false });
  expect(visibleArchivedIds()).toEqual([]);
  expect(useStore.getState().threads[archivedThread.id]?.archived).toBe(false);
});

it("keeps the thread in the archived list when unarchive fails", async () => {
  request.mockRejectedValueOnce(new Error("refused"));
  expect(await actions.updateThread(archivedThread.id, { archived: false })).toBe(false);
  expect(visibleArchivedIds()).toEqual([archivedThread.id]);
});
