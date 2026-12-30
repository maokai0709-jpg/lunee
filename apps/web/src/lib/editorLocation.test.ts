import { expect, it } from "vitest";
import { editorLocation, readFolder } from "./editorLocation";

it("keeps project files relative to the project", () => {
  const inside = { cwd: "/work/app", path: "src/a.ts", standalone: false };
  expect(editorLocation("/work/app", "./src/a.ts", "/work/app/src/a.ts")).toEqual(inside);
  expect(editorLocation("/work/app", "/work/app/src/a.ts", "/real/app/src/a.ts")).toEqual(inside);
  expect(editorLocation("/work/app", "~/app/src/a.ts", "/work/app/src/a.ts")).toEqual(inside);
  expect(editorLocation("C:\\app", "C:\\app\\src\\a.ts", "C:\\app\\src\\a.ts")).toEqual({ cwd: "C:\\app", path: "src/a.ts", standalone: false });
});

it("opens files outside the project from their own folder", () => {
  expect(editorLocation("/work/app", "~/.perplexity/AGENTS.md", "/home/me/.perplexity/AGENTS.md")).toEqual({ cwd: "/home/me/.perplexity", path: "AGENTS.md", standalone: true });
  expect(editorLocation("/work/app", "../app-two/a.ts", "/work/app-two/a.ts")).toEqual({ cwd: "/work/app-two", path: "a.ts", standalone: true });
  expect(editorLocation(null, "/a.txt", "/a.txt")).toEqual({ cwd: "/", path: "a.txt", standalone: true });
  expect(editorLocation(null, "C:\\a.txt", "C:\\a.txt")).toEqual({ cwd: "C:\\", path: "a.txt", standalone: true });
});

it("reads absolute paths without the project folder, which the core would reject", () => {
  expect(readFolder("/work/app", "src/a.ts")).toBe("/work/app");
  for (const path of ["~/.perplexity/AGENTS.md", "/etc/hosts", "C:\\a.txt"]) expect(readFolder("/work/app", path)).toBe("");
});
