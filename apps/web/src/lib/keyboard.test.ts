import { beforeAll, describe, expect, it, vi } from "vitest";

let ariaShortcut: typeof import("./keyboard").ariaShortcut;
let bindingProblem: typeof import("./keyboard").bindingProblem;

beforeAll(async () => {
  const fakeMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
  const fakeStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  vi.stubGlobal("localStorage", fakeStorage);
  vi.stubGlobal("matchMedia", fakeMedia);
  vi.stubGlobal("window", {
    navigator: { platform: "Linux", userAgent: "Linux" },
    localStorage: fakeStorage,
    matchMedia: fakeMedia,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal("document", {
    documentElement: {
      dataset: {},
      style: { setProperty: () => {}, removeProperty: () => {} },
      classList: { add: () => {}, remove: () => {}, toggle: () => {} },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal("navigator", { platform: "Linux", userAgent: "Linux" });
  vi.stubGlobal("location", { search: "" });
  const mod = await import("./keyboard");
  ariaShortcut = mod.ariaShortcut;
  bindingProblem = mod.bindingProblem;
});

describe("keyboard helpers", () => {
  it("allows bare function keys F1-F12 as standalone bindings", () => {
    expect(bindingProblem("sidebar", "f5")).toBeNull();
    expect(bindingProblem("sidebar", "f2")).toBeNull();
    expect(bindingProblem("sidebar", "f12")).toBeNull();
    expect(bindingProblem("sidebar", "fd")).toEqual({ kind: "modifier" });
    expect(bindingProblem("sidebar", "k")).toEqual({ kind: "modifier" });
  });

  it("formats ARIA key shortcuts with canonical casing", () => {
    expect(ariaShortcut("arrowup")).toBe("ArrowUp");
    expect(ariaShortcut("arrowdown")).toBe("ArrowDown");
    expect(ariaShortcut("pageup")).toBe("PageUp");
    expect(ariaShortcut("pagedown")).toBe("PageDown");
    expect(ariaShortcut("mod+k")).toMatch(/^(Meta|Control)\+K$/);
  });
});
