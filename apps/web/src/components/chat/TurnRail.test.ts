import { expect, it, vi } from "vitest";
import type { Item } from "~/api/types";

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

const { turnsFromItems } = await import("./TurnRail");

const user = (id: string, ordinal: number, text: string): Item => ({
  id, ordinal, ts: null, turnId: null, type: "user_message", content: [{ type: "text", text }],
});
const agent = (id: string, ordinal: number, text: string): Item => ({
  id, ordinal, ts: null, turnId: null, type: "agent_message", text, streaming: false,
});

it("leaves team handoffs out of the user turns", () => {
  const turns = turnsFromItems([
    user("u1", 1, "first"),
    agent("a1", 2, "answer"),
    user("u2", 3, "Handoff from 设计:\n\n@开发 build it\n\n[Lunee team context]\nYou are 开发"),
    agent("a2", 4, "built"),
    user("u3", 5, "next"),
  ]);
  expect(turns.map((turn) => [turn.itemId, turn.prompt, turn.reply])).toEqual([
    ["u1", "first", "answer"],
    ["u3", "next", null],
  ]);
});
