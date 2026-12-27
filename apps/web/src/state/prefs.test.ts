import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function makeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear(),
    _map: map,
  };
}

function stubBrowser(storage: ReturnType<typeof makeStorage>) {
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("location", { search: "" });
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    cb();
    return 0;
  });
  const classSet = new Set<string>();
  const styleMap = new Map<string, string>();
  vi.stubGlobal("document", {
    documentElement: {
      dataset: {} as Record<string, string>,
      lang: "en",
      classList: {
        contains: (c: string) => classSet.has(c),
        add: (c: string) => classSet.add(c),
        remove: (c: string) => classSet.delete(c),
        toggle: (c: string, force?: boolean) => (force ? classSet.add(c) : classSet.delete(c)),
      },
      style: {
        backgroundColor: "",
        setProperty: (k: string, v: string) => styleMap.set(k, v),
        removeProperty: (k: string) => styleMap.delete(k),
      },
    },
    querySelector: () => null,
  });
}

describe("prefs persistence", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps unsent local edits over stale remote prefs on reconnect and pushes immediately", async () => {
    const storage = makeStorage();
    storage.setItem("lunee:prefs", JSON.stringify({ fontStyle: "sans", themeId: "iris" }));
    storage.setItem("lunee:prefs:pending", JSON.stringify({ fontStyle: "sans" }));
    stubBrowser(storage);

    const push = vi.fn().mockResolvedValue(undefined);
    const { connectPrefs, usePrefs } = await import("./prefs");
    connectPrefs({ fontStyle: "serif", themeId: "iris" }, push);

    expect(usePrefs.getState().fontStyle).toBe("sans");
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0]?.[0]).toMatchObject({ fontStyle: "sans", themeId: "iris" });

    await vi.runAllTimersAsync();
    expect(storage.getItem("lunee:prefs:pending")).toBeNull();
  });

  it("flushes newer edits made while a previous prefs.set is still in flight", async () => {
    const storage = makeStorage();
    stubBrowser(storage);

    let resolveFirst!: () => void;
    const pushed: unknown[] = [];
    const push = vi.fn((snapshot: unknown) => {
      pushed.push(snapshot);
      if (pushed.length === 1) {
        return new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve();
    });

    const { connectPrefs, setFontStyle, savePrefs } = await import("./prefs");
    connectPrefs({ fontStyle: "serif" }, push);
    savePrefs({ paperGrain: true }, true);
    expect(push).toHaveBeenCalledTimes(1);

    // User switches fontStyle to sans while the earlier write is still in flight.
    setFontStyle("sans");
    resolveFirst();
    await Promise.resolve();
    await Promise.resolve();

    expect(push).toHaveBeenCalledTimes(2);
    expect(push.mock.calls[1]?.[0]).toMatchObject({ fontStyle: "sans", paperGrain: true });
    expect(storage.getItem("lunee:prefs:pending")).toBeNull();
  });

  it("keeps pending edits and retries after a rejected push", async () => {
    const storage = makeStorage();
    stubBrowser(storage);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const push = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);

    const { connectPrefs, setFontStyle } = await import("./prefs");
    connectPrefs({ fontStyle: "serif" }, push);
    setFontStyle("sans");
    await Promise.resolve();
    await Promise.resolve();

    expect(push).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.getItem("lunee:prefs:pending") ?? "{}")).toMatchObject({ fontStyle: "sans" });
    expect(warn).toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2000);
    expect(push).toHaveBeenCalledTimes(2);
    expect(storage.getItem("lunee:prefs:pending")).toBeNull();
  });
});
