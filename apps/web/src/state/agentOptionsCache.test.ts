import type { ConfigOption } from "~/api/types";
import type { CachedAgentOptions } from "./agentOptionsCache";
import { beforeEach, describe, expect, it, vi } from "vitest";

const request = vi.fn();
vi.mock("~/api/client", () => ({ client: () => ({ request }) }));
vi.mock("~/i18n", () => ({
  translate: (_lang: string, key: string, vars?: Record<string, string>) => (vars ? `${key}:${vars.agent}` : key),
}));
vi.mock("~/state/prefs", () => ({
  resolvedLanguage: () => "en",
  usePrefs: { getState: () => ({ language: "en" }) },
}));

const option = (id: string, category: ConfigOption["category"], currentValue: string, values: string[]) =>
  ({ id, name: id, category, currentValue, choices: values.map((value) => ({ value, name: value })) }) as unknown as ConfigOption;
const model = (currentValue: string) => option("model", "model", currentValue, ["auto", "pro"]);
const effort = (currentValue: string) => option("effort", "thought_level", currentValue, ["low", "medium", "high"]);
const result = (options: ConfigOption[], needsSession = false) => ({ options, commands: [], needsSession });

beforeEach(() => {
  vi.resetModules();
  request.mockReset();
});

// The cache lives at module scope, so each test imports it after resetModules.

describe("agent option cache with a chosen model", () => {
  it("keys models apart and sends selected", async () => {
    const { agentOptionsCacheKey, getCachedAgentOptions, loadAgentOptions } = await import("./agentOptionsCache");
    request.mockImplementation((_method: string, params: { selected?: Record<string, string> }) => {
      if (params.selected?.model === "pro") return Promise.resolve(result([model("pro"), effort("high")]));
      return Promise.resolve(result([model("auto")]));
    });
    expect(agentOptionsCacheKey("codex", "/work", { optionId: "model", value: "pro" })).not.toBe(
      agentOptionsCacheKey("codex", "/work", { optionId: "model", value: "auto" }),
    );
    expect(agentOptionsCacheKey("codex", "/work")).toBe(agentOptionsCacheKey("codex", "/work", null));
    const auto = await loadAgentOptions("codex", "/work", { selected: { optionId: "model", value: "auto" } });
    const pro = await loadAgentOptions("codex", "/work", { selected: { optionId: "model", value: "pro" } });
    expect(request).toHaveBeenNthCalledWith(1, "agents.options", { agentId: "codex", cwd: "/work", selected: { model: "auto" } });
    expect(request).toHaveBeenNthCalledWith(2, "agents.options", { agentId: "codex", cwd: "/work", selected: { model: "pro" } });
    expect(getCachedAgentOptions("codex", "/work", { optionId: "model", value: "auto" }).options).toEqual(auto.options);
    expect(getCachedAgentOptions("codex", "/work", { optionId: "model", value: "pro" }).options).toEqual(pro.options);
    expect(getCachedAgentOptions("codex", "/work").loaded).toBe(false);

    request.mockResolvedValue(result([model("auto")]));
    await loadAgentOptions("codex", "/work");
    expect(request).toHaveBeenLastCalledWith("agents.options", { agentId: "codex", cwd: "/work" });
  });

  it("prepares once after needsSession", async () => {
    const { loadAgentOptions } = await import("./agentOptionsCache");
    const calls: { prepare?: boolean; selected?: Record<string, string> }[] = [];
    request.mockImplementation((_method: string, params: { prepare?: boolean; selected?: Record<string, string> }) => {
      calls.push(params);
      return Promise.resolve(params.prepare ? result([model("pro"), effort("medium")]) : result([], true));
    });
    const loaded = await loadAgentOptions("codex", "/work", { selected: { optionId: "model", value: "pro" } });
    expect(calls).toEqual([
      { agentId: "codex", cwd: "/work", selected: { model: "pro" } },
      { agentId: "codex", cwd: "/work", selected: { model: "pro" }, prepare: true },
    ]);
    expect(loaded.error).toBeNull();
    expect(loaded.options.map((entry) => entry.currentValue)).toEqual(["pro", "medium"]);
  });

  it("fails without looping when prepare still needs a session", async () => {
    const { loadAgentOptions } = await import("./agentOptionsCache");
    request.mockResolvedValue(result([], true));
    const loaded = await loadAgentOptions("codex", "/work", { selected: { optionId: "model", value: "pro" } });
    expect(request).toHaveBeenCalledTimes(2);
    expect(loaded.error).toBe("composer.modelUnavailable");
  });

  it("fails when the model was withdrawn", async () => {
    const { loadAgentOptions } = await import("./agentOptionsCache");
    request.mockResolvedValue(result([model("auto")]));
    const loaded = await loadAgentOptions("codex", "/work", {
      selected: { optionId: "model", value: "pro" },
      agentName: "Codex",
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(loaded.error).toBe("composer.modelWithdrawn:Codex");
  });
});
describe("selected model option state", () => {
  const selected = { optionId: "model", value: "pro" };
  const entry = (
    options: ConfigOption[],
    state: { loaded?: boolean; loading?: boolean; error?: string | null } = {},
  ): CachedAgentOptions => ({
    options,
    commands: [],
    needsSession: false,
    loading: state.loading ?? false,
    loaded: state.loaded ?? true,
    error: state.error ?? null,
    revision: 0,
  });

  it("loads on the first read", async () => {
    const { selectedModelOptions } = await import("./agentOptionsCache");
    expect(selectedModelOptions(selected, undefined)).toEqual({ options: undefined, loading: true, error: null });
  });

  it("uses the options of a successful load", async () => {
    const { selectedModelOptions } = await import("./agentOptionsCache");
    const options = [model("pro"), effort("high")];
    expect(selectedModelOptions(selected, entry(options))).toEqual({ options, loading: false, error: null });
  });

  it("reports a failure without options", async () => {
    const { selectedModelOptions } = await import("./agentOptionsCache");
    expect(selectedModelOptions(selected, entry([], { error: "boom" }))).toEqual({ options: undefined, loading: false, error: "boom" });
  });

  it("shows loading while retrying a failed load", async () => {
    const { selectedModelOptions } = await import("./agentOptionsCache");
    expect(selectedModelOptions(selected, entry([], { loading: true }))).toEqual({ options: undefined, loading: true, error: null });
  });

  it("keeps usable options during a background refresh", async () => {
    const { selectedModelOptions } = await import("./agentOptionsCache");
    const options = [model("pro"), effort("high")];
    expect(selectedModelOptions(selected, entry(options, { loading: true }))).toEqual({ options, loading: false, error: null });
  });
});

describe("reloading after a failed model load", () => {
  it("requests again and clears the error on success", async () => {
    const { getCachedAgentOptions, loadAgentOptions } = await import("./agentOptionsCache");
    const selected = { optionId: "model", value: "pro" };
    request.mockRejectedValueOnce(new Error("boom"));
    const failed = await loadAgentOptions("codex", "/work", { selected, revision: 1 });
    expect(failed.error).toBe("boom");

    let finish!: () => void;
    request.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(result([model("pro"), effort("high")]));
      }),
    );
    const retrying = loadAgentOptions("codex", "/work", { selected, revision: 1 });
    const during = getCachedAgentOptions("codex", "/work", selected);
    expect(during.loading).toBe(true);
    expect(during.loaded).toBe(true);
    expect(during.error).toBeNull();

    finish();
    const loaded = await retrying;
    expect(request).toHaveBeenCalledTimes(2);
    expect(loaded.error).toBeNull();
    expect(loaded.options.map((entry) => entry.currentValue)).toEqual(["pro", "high"]);
    expect(getCachedAgentOptions("codex", "/work", selected).error).toBeNull();
  });
});
