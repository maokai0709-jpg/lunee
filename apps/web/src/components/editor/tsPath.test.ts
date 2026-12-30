import { EditorState } from "@codemirror/state";
import { CompletionContext } from "@codemirror/autocomplete";
import { describe, expect, it } from "vitest";
import {
  candidateModulePaths,
  extractImportSpecifiers,
  extractReferencePaths,
  normalizeVirtualPath,
  resolveTsconfigAlias,
  typesEntryFromPackageJson,
} from "./tsPath";
import { applySpansToText } from "./lspTextEdits";
import { completionKeywordsFacet, keywordsForLanguageKey, localFallbackSource } from "./lspCompletion";

describe("virtual TS path helpers", () => {
  it("normalizes posix, windows and parent-relative paths", () => {
    expect(normalizeVirtualPath("/proj/src/../lib/a.ts")).toBe("/proj/lib/a.ts");
    expect(normalizeVirtualPath("C:\\repo\\src\\..\\main.ts")).toBe("C:/repo/main.ts");
    expect(normalizeVirtualPath("/proj//src//index.ts")).toBe("/proj/src/index.ts");
  });

  it("prefers ts sources over js inputs and proposes index files", () => {
    const list = candidateModulePaths("/proj/src/utils.js");
    expect(list[0]).toBe("/proj/src/utils.ts");
    expect(list).toContain("/proj/src/utils/index.ts");
    expect(list).toContain("/proj/src/utils.js");
  });

  it("extracts module imports and triple-slash type references", () => {
    const code = `import { a } from "pkg-a";\nimport("./lazy-mod");\nexport * from './exp';\n/// <reference types="node" />`;
    const specs = extractImportSpecifiers(code);
    expect(specs).toContain("pkg-a");
    expect(specs).toContain("./lazy-mod");
    expect(specs).toContain("./exp");
    expect(extractReferencePaths('/// <reference path="./extra.d.ts" />')).toEqual(["./extra.d.ts"]);
  });

  it("resolves wildcard tsconfig path aliases", () => {
    expect(resolveTsconfigAlias("@/components/Button", "/repo", ".", { "@/*": ["src/*"] })).toBe("/repo/src/components/Button");
    expect(resolveTsconfigAlias("other", "/repo", ".", { "@/*": ["src/*"] })).toBeNull();
  });

  it("reads types entry from package.json fields and exports", () => {
    expect(typesEntryFromPackageJson({ typings: "dist/index.d.ts" })).toBe("dist/index.d.ts");
    expect(typesEntryFromPackageJson({ exports: { ".": { types: "./dist/types.d.ts" } } })).toBe("./dist/types.d.ts");
    expect(typesEntryFromPackageJson({ main: "dist/index.js" })).toBe("dist/index.d.ts");
    expect(typesEntryFromPackageJson({})).toBe("index.d.ts");
  });
});

describe("span text edits and local completion fallback", () => {
  it("applies non-overlapping span edits sorted in reverse order", () => {
    expect(applySpansToText("abcdef", [
      { start: 1, length: 2, newText: "XY" },
      { start: 6, length: 0, newText: "!" },
    ])).toBe("aXYdef!");
  });

  it("offers keywords and file words when no backend source exists", async () => {
    const doc = "const myVariableName = 1;\nmyVa";
    const state = EditorState.create({
      doc,
      extensions: [completionKeywordsFacet.of(keywordsForLanguageKey("typescript"))],
    });
    const ctx = new CompletionContext(state, doc.length, false);
    const result = await localFallbackSource(ctx);
    expect(result).not.toBeNull();
    expect(result?.options.some((o) => o.label === "myVariableName")).toBe(true);
  });
});
