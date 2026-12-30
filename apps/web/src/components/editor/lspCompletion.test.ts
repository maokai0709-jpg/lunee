import { EditorState } from "@codemirror/state";
import { snippet } from "@codemirror/autocomplete";
import { describe, expect, it } from "vitest";
import { lspToSnippet, completionTypeForKind } from "./lspCompletion";
import { applyTextEditsToString, offsetAtLspPosition } from "./lspTextEdits";

function instantiateSnippet(lspTemplate: string) {
  let state = EditorState.create({ doc: "" });
  snippet(lspToSnippet(lspTemplate))(
    { state, dispatch: (tr) => { state = tr.state; } },
    null,
    0,
    0,
  );
  return {
    text: state.doc.toString(),
    selected: state.sliceDoc(state.selection.main.from, state.selection.main.to),
  };
}

describe("LSP completion snippet and kind helpers", () => {
  it("expands numeric and default-value placeholders into real snippet fields", () => {
    expect(instantiateSnippet("fn $1($2)$0").text).toBe("fn ()");
    const withDefaults = instantiateSnippet("fn ${1:foo}(${2:bar})$0");
    expect(withDefaults.text).toBe("fn foo(bar)");
    expect(withDefaults.selected).toBe("foo");
  });

  it("keeps escaped dollar, brace and variable-like literals literal", () => {
    expect(instantiateSnippet("price \\$10 and \\${a} and \\}").text).toBe("price $10 and ${a} and }");
    expect(instantiateSnippet("\\$1").text).toBe("$1");
  });

  it("maps LSP completion kinds to styled icon types", () => {
    expect(completionTypeForKind(3)).toBe("function");
    expect(completionTypeForKind(2)).toBe("method");
    expect(completionTypeForKind(7)).toBe("class");
    expect(completionTypeForKind(8)).toBe("interface");
    expect(completionTypeForKind(14)).toBe("keyword");
    expect(completionTypeForKind(15)).toBe("snippet");
    expect(completionTypeForKind(999)).toBe("text");
  });
});

describe("LSP position and text edit application", () => {
  it("maps line/character offsets treating characters as UTF-16 units", () => {
    const text = "ab\n😀x\n中文";
    // Offsets in UTF-16 units: "ab\n" is 3 units, "😀" is 2 units, so "x" is at index 5 and line 2 starts at index 7.
    expect(offsetAtLspPosition(text, 1, 3)).toBe(6);
    expect(offsetAtLspPosition(text, 2, 1)).toBe(8);
    expect(offsetAtLspPosition(text, 99, 99)).toBe(text.length);
  });

  it("applies additionalTextEdits out of order without shifting earlier ranges", () => {
    const src = "import a from 'a';\nconst x = useState(0);\nconsole.log(x);\n";
    const next = applyTextEditsToString(src, [
      {
        range: { start: { line: 1, character: 10 }, end: { line: 1, character: 18 } },
        newText: "useMemo",
      },
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        newText: "import { useMemo } from 'react';\n",
      },
    ]);
    expect(next).toBe("import { useMemo } from 'react';\nimport a from 'a';\nconst x = useMemo(0);\nconsole.log(x);\n");
  });
});
