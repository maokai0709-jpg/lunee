import { expect, it, vi } from "vitest";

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
const { RpcFailure } = await import("~/api/protocol");


it("answers a pending reload prompt with no when another prompt replaces it", async () => {
  request.mockImplementation((method: string) =>
    method === "threads.setOption" || method === "threads.detach"
      ? Promise.reject(new RpcFailure("background_work", "busy"))
      : new Promise(() => undefined),
  );
  useStore.setState({ open: { first: { options: [] }, second: { options: [] } } } as never);

  const first = actions.setOption("first", "model", "a");
  await vi.waitFor(() => expect(useStore.getState().detachPrompt?.threadId).toBe("first"));
  await actions.detach("second");

  expect(await first).toBe(false);
  expect(useStore.getState().detachPrompt?.threadId).toBe("second");
});
