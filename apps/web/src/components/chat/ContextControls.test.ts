import { describe, expect, it } from "vitest";
import type { ConfigOption } from "~/api/types";
import { findNativeContextOption } from "./optionChoices";

function opt(patch: Partial<ConfigOption> & Pick<ConfigOption, "id" | "name" | "category">): ConfigOption {
  return {
    description: null,
    currentValue: "a",
    choices: [{ value: "a", name: "A", description: null, group: null, danger: false }],
    ...patch,
  };
}

describe("findNativeContextOption", () => {
  it("detects native context window options like CodeBuddy", () => {
    const context = opt({ id: "context_window", name: "Context", category: "other", currentValue: "300000" });
    const options = [
      opt({ id: "model", name: "Model", category: "model" }),
      opt({ id: "thought_level", name: "Deep Thinking", category: "thought_level" }),
      context,
    ];
    expect(findNativeContextOption(options)).toBe(context);
  });

  it("ignores model options, empty choice lists, and unrelated options", () => {
    const options = [
      opt({ id: "model_context", name: "Model", category: "model" }),
      opt({ id: "context_window", name: "Context", category: "other", choices: [] }),
      opt({ id: "reasoning_effort", name: "Reasoning Effort", category: "thought_level" }),
      opt({ id: "workflow_mode", name: "Workflow mode", category: "other" }),
    ];
    expect(findNativeContextOption(options)).toBeUndefined();
  });
});
