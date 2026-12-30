import { beforeEach, expect, it, vi } from "vitest";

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
    history: { state: null, replaceState: listen },
    document: {
      addEventListener: listen,
      querySelector: () => null,
      documentElement: { dataset: {}, classList: { toggle: listen }, style: { setProperty: listen, removeProperty: listen } },
    },
  });
});

const { actions, useStore } = await import("./store");
const { savePrefs } = await import("./prefs");

const terminal = (id: string) => ({ id, title: id, cwd: "/work" });
const closed = () => request.mock.calls.filter(([method]) => method === "terminal.close").map(([, params]) => params);

beforeEach(() => {
  request.mockReset().mockResolvedValue({});
  savePrefs({ tabGroups: {} });
  useStore.setState({ terminalTabs: { gone: [terminal("t1")], child: [terminal("t2")], other: [terminal("t3")] }, route: { view: "terminal", tabRoot: "gone", terminalId: "t1", cwd: "/work" } });
});

it("ends the terminals of a deleted thread and its sub-sessions", async () => {
  expect(await actions.deleteThread("gone", ["child"])).toBe(true);
  expect(closed()).toEqual([{ id: "t1", kill: true }, { id: "t2", kill: true }]);
  expect(useStore.getState().terminalTabs).toEqual({ other: [terminal("t3")] });
  expect(useStore.getState().route).toEqual({ view: "empty" });
});

it("hands the terminals to the thread that stays in the group", async () => {
  savePrefs({ tabGroups: { gone: { tabs: ["gone", "stays"] } } });
  expect(await actions.deleteThread("gone", [])).toBe(true);
  expect(closed()).toEqual([]);
  expect(useStore.getState().terminalTabs.stays).toEqual([terminal("t1")]);
  expect(useStore.getState().route).toMatchObject({ view: "terminal", tabRoot: "stays", terminalId: "t1" });
});

it("leaves the terminals running when the thread could not be deleted", async () => {
  request.mockRejectedValueOnce(new Error("refused"));
  expect(await actions.deleteThread("gone", ["child"])).toBe(false);
  expect(closed()).toEqual([]);
  expect(useStore.getState().terminalTabs.gone).toEqual([terminal("t1")]);
});
