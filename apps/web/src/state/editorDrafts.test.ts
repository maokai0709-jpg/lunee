import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearEditorDrafts, getEditorDraft, hasEditorDrafts, setEditorDraft, withEditorDraft } from "./editorDrafts";

const page = new EventTarget();
const leavingWarns = () => !page.dispatchEvent(new Event("beforeunload", { cancelable: true }));
const draft = (text: string) => ({ text, savedText: "saved", modifiedMs: 1 });

beforeEach(() => void vi.stubGlobal("window", page));
afterEach(() => {
  clearEditorDrafts("a");
  clearEditorDrafts("b");
  vi.unstubAllGlobals();
});

it("keeps the same file name apart in two editor tabs", () => {
  setEditorDraft("a", "AGENTS.md", draft("from a"));
  expect(getEditorDraft("b", "AGENTS.md")).toBeUndefined();
  setEditorDraft("b", "AGENTS.md", draft("from b"));
  expect(getEditorDraft("a", "AGENTS.md")?.text).toBe("from a");
  clearEditorDrafts("a");
  expect(hasEditorDrafts("a")).toBe(false);
  expect(getEditorDraft("b", "AGENTS.md")?.text).toBe("from b");
});

it("warns before the page closes only while a draft is unsaved", () => {
  expect(leavingWarns()).toBe(false);
  setEditorDraft("a", "one.ts", draft("1"));
  setEditorDraft("a", "two.ts", draft("2"));
  setEditorDraft("a", "one.ts", null);
  expect(leavingWarns()).toBe(true);
  setEditorDraft("a", "two.ts", null);
  expect(hasEditorDrafts("a")).toBe(false);
  expect(leavingWarns()).toBe(false);
});

it("reopens a file with its draft and flags a change on disk", () => {
  expect(withEditorDraft(undefined, "disk", 2)).toEqual({ text: "disk", savedText: "disk", modifiedMs: 2, conflict: false });
  expect(withEditorDraft(draft("mine"), "saved", 1)).toEqual({ text: "mine", savedText: "saved", modifiedMs: 1, conflict: false });
  expect(withEditorDraft(draft("mine"), "theirs", 2)).toEqual({ text: "mine", savedText: "saved", modifiedMs: 1, conflict: true });
});
