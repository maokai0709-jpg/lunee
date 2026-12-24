import { describe, expect, it } from "vitest";
import { extractMultiplier } from "./optionChoices";

describe("extractMultiplier", () => {
  it("extracts credit multipliers from CodeBuddy and Qoder CN model descriptions", () => {
    expect(extractMultiplier("x0.29 credits", "Hy4")).toBe("0.29x");
    expect(extractMultiplier("x0.00 credits", "Hy4.1 flash")).toBe("0x");
    expect(extractMultiplier("x0.53", "Qwen4-Max")).toBe("0.53x");
    expect(extractMultiplier("x0.7 credits", "MiniMax-M4-Highspeed")).toBe("0.7x");
    expect(extractMultiplier("Reasoning · Vision · 0.30x Credit", "Auto (default)")).toBe("0.3x");
    expect(extractMultiplier("Reasoning · Vision · New · 0.40x Credit", "Qwen4-Max")).toBe("0.4x");
    expect(extractMultiplier("Reasoning · Vision · New · 0.04x Credit", "Qwen3.8-Flash")).toBe("0.04x");
  });

  it("ignores descriptions without a credit multiplier", () => {
    expect(extractMultiplier("Fable 5.2 · For your toughest challenges · $8/$40 per Mtok", "Fable")).toBeNull();
    expect(extractMultiplier("Custom Opus model (1M context)", "auto/deepseek-v4.1-flash-1017[1m]")).toBeNull();
    expect(extractMultiplier("magpie/auto/deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash")).toBeNull();
    expect(extractMultiplier(null, "Gemini Neon")).toBeNull();
  });
});
