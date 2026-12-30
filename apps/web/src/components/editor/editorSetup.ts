import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, drawSelection, dropCursor, crosshairCursor, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection } from "@codemirror/view";
import { Prec } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, indentUnit, syntaxHighlighting, HighlightStyle } from "@codemirror/language";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { lintKeymap } from "@codemirror/lint";
import { closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { tags } from "@lezer/highlight";
import { DEFAULT_MONO_FONT_STACK } from "~/lib/fonts";

const lightSyntax = HighlightStyle.define([
  { tag: tags.keyword, color: "#cf222e" },
  { tag: tags.controlKeyword, color: "#cf222e" },
  { tag: tags.operatorKeyword, color: "#cf222e" },
  { tag: tags.typeName, color: "#953800" },
  { tag: tags.className, color: "#953800" },
  { tag: tags.tagName, color: "#116329" },
  { tag: tags.propertyName, color: "#0550ae" },
  { tag: tags.attributeName, color: "#0550ae" },
  { tag: tags.function(tags.variableName), color: "#8250df" },
  { tag: tags.variableName, color: "#1f2328" },
  { tag: tags.string, color: "#0a3069" },
  { tag: tags.number, color: "#0550ae" },
  { tag: tags.bool, color: "#0550ae" },
  { tag: tags.comment, color: "#6e7781", fontStyle: "italic" },
  { tag: tags.meta, color: "#8250df" },
]);

const darkSyntax = HighlightStyle.define([
  { tag: tags.keyword, color: "#c586c0" },
  { tag: tags.controlKeyword, color: "#c586c0" },
  { tag: tags.operatorKeyword, color: "#569cd6" },
  { tag: tags.typeName, color: "#4ec9b0" },
  { tag: tags.className, color: "#4ec9b0" },
  { tag: tags.tagName, color: "#569cd6" },
  { tag: tags.propertyName, color: "#9cdcfe" },
  { tag: tags.attributeName, color: "#9cdcfe" },
  { tag: tags.function(tags.variableName), color: "#dcdcaa" },
  { tag: tags.variableName, color: "#d4d4d4" },
  { tag: tags.string, color: "#ce9178" },
  { tag: tags.number, color: "#b5cea8" },
  { tag: tags.bool, color: "#569cd6" },
  { tag: tags.comment, color: "#6a9955", fontStyle: "italic" },
  { tag: tags.meta, color: "#c586c0" },
]);

export function syntaxThemeExtension(isDark: boolean): Extension {
  return syntaxHighlighting(isDark ? darkSyntax : lightSyntax, { fallback: true });
}

export function uiThemeExtension(isDark: boolean): Extension {
  return EditorView.theme(
    {
      "&": {
        height: "100%",
        fontSize: "13px",
        color: isDark ? "#e4e4e7" : "#18181b",
        backgroundColor: "transparent",
      },
      ".cm-content": {
        fontFamily: DEFAULT_MONO_FONT_STACK,
        caretColor: isDark ? "#e4e4e7" : "#18181b",
        padding: "8px 0",
      },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: isDark ? "#e4e4e7" : "#18181b" },
      "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
        backgroundColor: isDark ? "rgba(99, 160, 255, 0.24)" : "rgba(37, 99, 235, 0.16)",
      },
      ".cm-activeLine": { backgroundColor: isDark ? "rgba(255,255,255,0.035)" : "rgba(0,0,0,0.025)" },
      ".cm-gutters": {
        backgroundColor: "transparent",
        color: isDark ? "rgba(228,228,231,0.38)" : "rgba(24,24,27,0.42)",
        border: "none",
        fontFamily: DEFAULT_MONO_FONT_STACK,
        fontSize: "12px",
      },
      ".cm-activeLineGutter": {
        backgroundColor: "transparent",
        color: isDark ? "#e4e4e7" : "#18181b",
      },
      ".cm-matchingBracket": {
        backgroundColor: isDark ? "rgba(88,166,255,0.2)" : "rgba(9,105,218,0.16)",
        outline: "1px solid rgba(88,166,255,0.45)",
      },
      ".cm-foldPlaceholder": {
        backgroundColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)",
        border: "none",
        borderRadius: "4px",
        padding: "0 6px",
      },
      "&.cm-focused": { outline: "none" },
      ".cm-scroller": {
        fontFamily: `${DEFAULT_MONO_FONT_STACK}, monospace`,
        lineHeight: "1.55",
        overflow: "auto",
      },
      ".cm-panels": {
        backgroundColor: isDark ? "#18181b" : "#f4f4f5",
        color: isDark ? "#e4e4e7" : "#18181b",
      },
      ".cm-search": { padding: "4px 8px" },
      ".cm-search input, .cm-search button": { borderRadius: "4px" },
    },
    { dark: isDark },
  );
}

export function baseEditorExtensions(): Extension[] {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    foldGutter(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    indentUnit.of("  "),
    bracketMatching(),
    closeBrackets(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    Prec.high(
      keymap.of([
        ...closeBracketsKeymap,
        ...searchKeymap,
        ...completionKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...lintKeymap,
      ]),
    ),
    keymap.of([...defaultKeymap, indentWithTab]),
  ];
}
