import { describe, expect, it } from "vitest";
import { breadcrumbPathAtLine, fallbackOutlineSymbols, flattenDocumentSymbols } from "./breadcrumbs";
import { parseUnifiedDiffLines } from "./gitDiffGutter";
import { sortJsonText } from "./lspWidgets";
import { errorMessage } from "~/state/toast";

describe("parseUnifiedDiffLines", () => {
  it("classifies added, modified, and deleted hunks", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,5 +1,6 @@",
      " line1",
      "-old2",
      "+new2",
      "+added3",
      " line4",
      "-removed5",
      " line6",
    ].join("\n");
    expect(parseUnifiedDiffLines(diff)).toEqual([
      { line: 2, kind: "modify" },
      { line: 3, kind: "add" },
      { line: 5, kind: "del" },
    ]);
  });

  it("handles pure additions", () => {
    const diff = ["@@ -0,0 +1,2 @@", "+hello", "+world"].join("\n");
    expect(parseUnifiedDiffLines(diff)).toEqual([
      { line: 1, kind: "add" },
      { line: 2, kind: "add" },
    ]);
  });
});

describe("breadcrumbs", () => {
  it("flattens nested document symbols and resolves enclosing path", () => {
    const syms = flattenDocumentSymbols([
      {
        name: "MyClass",
        kind: 5,
        range: { start: { line: 0, character: 0 }, end: { line: 20, character: 0 } },
        children: [
          {
            name: "run",
            kind: 6,
            range: { start: { line: 4, character: 2 }, end: { line: 10, character: 2 } },
          },
        ],
      },
    ]);
    expect(breadcrumbPathAtLine(syms, 7).map((s) => s.name)).toEqual(["MyClass", "run"]);
    expect(breadcrumbPathAtLine(syms, 15).map((s) => s.name)).toEqual(["MyClass"]);
  });

  it("extracts fallback symbols from source text", () => {
    const syms = fallbackOutlineSymbols("export class App {\n}\nexport function boot() {\n}\n");
    expect(syms.map((s) => s.name)).toEqual(["App", "boot"]);
  });
});

describe("sortJsonText & errorMessage", () => {
  it("sorts nested object keys while keeping indentation and trailing newline", () => {
    const src = '{\n  "z": 1,\n  "a": {\n    "d": 2,\n    "b": 3\n  }\n}\n';
    expect(sortJsonText(src)).toBe('{\n  "a": {\n    "b": 3,\n    "d": 2\n  },\n  "z": 1\n}\n');
  });

  it("extracts message from plain JSON-RPC error objects", () => {
    expect(errorMessage({ code: -32601, message: "Unhandled method" })).toBe("Unhandled method");
  });
});
