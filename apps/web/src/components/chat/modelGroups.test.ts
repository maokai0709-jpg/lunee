import { describe, expect, it } from "vitest";
import type { ConfigOption } from "~/api/types";
import { groupModels, isGroupedModelList, splitModelName } from "./modelGroups";

const choice = (value: string, name: string) => ({ value, name, description: null, group: null, danger: false });
const option = (choices: ConfigOption["choices"], category: ConfigOption["category"] = "model"): ConfigOption => ({
  id: "model",
  name: "Model",
  description: null,
  category,
  currentValue: choices[0]?.value ?? "",
  choices,
});

describe("model groups", () => {
  it("splits on the spaced separator only", () => {
    expect(splitModelName("DeepSeek V4.1 Flash 1017 · 书生·端砚")).toEqual({ label: "DeepSeek V4.1 Flash 1017", section: "书生·端砚" });
    expect(splitModelName("Gemini Neon")).toEqual({ label: "Gemini Neon", section: "" });
  });

  it("groups omp's catalog by provider with the routing group first and tells same-named models apart", () => {
    const models = option([
      choice("magpie/auto/deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017 · routing group"),
      choice("magpie/auto/deepseek-flash", "DeepSeek V4.1 Flash 1017 · routing group"),
      choice("magpie/clinepass/cline-pass/deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017 · ClinePass"),
      choice("magpie/intern-inkstone/deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017 · 书生·端砚"),
    ]);
    expect(isGroupedModelList(models)).toBe(true);
    const { groups } = groupModels(models);
    expect(groups.map((group) => group.section)).toEqual(["routing group", "ClinePass", "书生·端砚"]);
    expect(groups[0]!.choices.map((entry) => entry.hint)).toEqual(["magpie/auto/deepseek-v4.1-flash-1017", "magpie/auto/deepseek-flash"]);
    expect(groups[1]!.choices[0]!.hint).toBeUndefined();
  });

  it("drops repeated ids and Claude aliases of a listed model", () => {
    const models = option([
      choice("default", "Default (recommended)"),
      choice("opus", "auto/deepseek-v4.1-flash-1017[1m]"),
      choice("auto/deepseek-v4.1-flash-1017[1m]", "DeepSeek V4.1 Flash 1017 · routing group"),
      choice("auto/deepseek-v4.1-flash-1017[1m]", "DeepSeek V4.1 Flash 1017 · routing group"),
      choice("ant-ling/Ling-3.2-flash[1m]", "Ling 3.2 Flash · Ant Ling"),
    ]);
    const { choices } = groupModels(models);
    expect(choices.map((entry) => entry.value)).toEqual(["default", "auto/deepseek-v4.1-flash-1017[1m]", "ant-ling/Ling-3.2-flash[1m]"]);
  });

  it("does not treat single-provider lists as grouped", () => {
    expect(isGroupedModelList(option([choice("a", "Gemini Neon"), choice("b", "Gemini Carbon")]))).toBe(false);
  });
});
