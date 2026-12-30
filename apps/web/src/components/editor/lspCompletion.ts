import {
  autocompletion,
  completeAnyWord,
  insertCompletionText,
  snippet,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { Facet, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { LSPPlugin } from "@codemirror/lsp-client";
import { offsetAtLspPosition } from "./lspTextEdits";

interface RawCompletionItem {
  label: string;
  kind?: number;
  detail?: string;
  documentation?: unknown;
  filterText?: string;
  sortText?: string;
  insertText?: string;
  insertTextFormat?: number;
  textEdit?: {
    range?: { start: LspPosition; end: LspPosition };
    insert?: { start: LspPosition; end: LspPosition };
    newText?: string;
  };
  additionalTextEdits?: { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }[];
  commitCharacters?: string[];
  command?: { command: string; arguments?: unknown[] };
  data?: unknown;
  [key: string]: unknown;
}

interface LspPosition {
  line: number;
  character: number;
}

interface RawTextEdit {
  range: { start: LspPosition; end: LspPosition };
  newText: string;
}

export function lspToSnippet(text: string): string {
  return text.replace(/\\\$\{/g, "$\\{").replace(/\\([$}\\])|\$(\d+)/g, (_m, esc, field) => esc || `\${${field}}`);
}

export function completionTypeForKind(kind?: number): string {
  switch (kind) {
    case 1: return "text";
    case 2: return "method";
    case 3: return "function";
    case 4: return "constructor";
    case 5: return "field";
    case 6: return "variable";
    case 7: return "class";
    case 8: return "interface";
    case 9: return "module";
    case 10: return "property";
    case 11: return "unit";
    case 12: return "value";
    case 13: return "enum";
    case 14: return "keyword";
    case 15: return "snippet";
    case 16: return "color";
    case 17: return "file";
    case 18: return "reference";
    case 19: return "folder";
    case 20: return "enumMember";
    case 21: return "constant";
    case 22: return "struct";
    case 23: return "event";
    case 24: return "operator";
    case 25: return "typeParameter";
    default: return "text";
  }
}

function iconTypeFor(itemType: string): string {
  switch (itemType) {
    case "function": case "method": case "constructor": return "function";
    case "class": case "struct": return "class";
    case "interface": case "typeParameter": return "interface";
    case "variable": case "field": case "property": return "variable";
    case "constant": case "value": case "unit": case "enum": case "enumMember": return "constant";
    case "keyword": case "operator": case "event": return "keyword";
    case "module": return "module";
    case "snippet": return "snippet";
    case "color": return "color";
    case "file": return "file";
    case "folder": return "folder";
    case "reference": return "reference";
    default: return "text";
  }
}

const ICON_SVGS: Record<string, string> = {
  function: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 3.2c-1.8-.6-2.6.5-2.7 2v7.4c-.1 1.6-1.2 2.3-2.6 1.5"/><path d="M4.5 7.2h5.5"/><path d="m11.5 6.5 2 1.7-2 1.7"/></svg>',
  class: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.2 13 4.8v6.4L8 13.8 3 11.2V4.8L8 2.2Z"/><path d="M5.2 9.2V7.6c0-.7.5-1.2 1.2-1.2h1.2"/></svg>',
  interface: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="5.2"/><path d="M8 5.6v4.8M6.4 5.6h3.2M6.4 10.4h3.2"/></svg>',
  variable: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.2 6.4 11.8 9.8 4.2"/><path d="M9.8 6.4 12.6 4.2"/></svg>',
  constant: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5"/><path d="M5.6 8h4.8M7 6l1 2-1 2"/></svg>',
  keyword: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5.8 3.5 2.5 8l3.3 4.5M10.2 3.5 13.5 8l-3.3 4.5"/></svg>',
  module: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="2.6" y="2.6" width="4.4" height="4.4" rx="1"/><rect x="9" y="2.6" width="4.4" height="4.4" rx="1"/><rect x="2.6" y="9" width="4.4" height="4.4" rx="1"/><rect x="9" y="9" width="4.4" height="4.4" rx="1"/></svg>',
  snippet: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 4.2 2.4 8l3.1 3.8M10.5 4.2 13.6 8l-3.1 3.8M9 3.2l-2 9.6"/></svg>',
  color: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="4.8"/><circle cx="8" cy="8" r="2" fill="currentColor"/></svg>',
  file: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M3.5 2.5h6l3 3v8h-9v-11Z"/><path d="M9.5 2.5v3h3"/></svg>',
  folder: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M2 4h4.2l1.4 1.6H14v7.4H2V4Z"/></svg>',
  reference: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3.5h7.5V11M12.2 3.8 4 12"/></svg>',
  text: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 4h8M8 4v8.5M6.3 12.5h3.4"/></svg>',
};

const renderTypeIcon = (completion: Completion): Node | null => {
  const iconKey = iconTypeFor(completion.type ?? "text");
  const span = document.createElement("span");
  span.className = `cm-lsp-icon cm-lsp-icon-${iconKey}`;
  span.innerHTML = ICON_SVGS[iconKey] ?? ICON_SVGS.text!;
  return span;
};

function lspItemText(item: RawCompletionItem): string {
  const textEdit = item.textEdit as { newText?: string } | undefined;
  return textEdit?.newText ?? item.insertText ?? item.label;
}

function resolveCached(clientObj: LSPPlugin["client"], item: RawCompletionItem): Promise<RawCompletionItem> {
  if (!(clientObj.serverCapabilities?.completionProvider && typeof clientObj.serverCapabilities.completionProvider === "object" && clientObj.serverCapabilities.completionProvider.resolveProvider)) {
    return Promise.resolve(item);
  }
  let resolveCache = resolveCaches.get(clientObj);
  if (!resolveCache) {
    resolveCache = new WeakMap();
    resolveCaches.set(clientObj, resolveCache);
  }
  const cached = resolveCache.get(item);
  if (cached) return cached;
  const p = clientObj
    .request("completionItem/resolve", item)
    .then((res) => (res && typeof res === "object" ? (res as RawCompletionItem) : item), () => item);
  resolveCache.set(item, p);
  return p;
}

const resolveCaches = new WeakMap<LSPPlugin["client"], WeakMap<object, Promise<RawCompletionItem>>>();

function buildDetail(detail?: string): string | undefined {
  if (!detail) return undefined;
  const clean = detail.replace(/\s+/g, " ").trim();
  return clean.length > 70 ? `${clean.slice(0, 67)}...` : clean;
}

function completionRange(docText: string, result: unknown, pos: number): { from: number; to: number } {
  const r = (Array.isArray(result) ? { items: result } : result) as { items?: RawCompletionItem[]; itemDefaults?: { editRange?: { start: LspPosition; end: LspPosition } | { insert: { start: LspPosition; end: LspPosition }; replace: { start: LspPosition; end: LspPosition } } } } | null;
  const items = r?.items ?? [];
  const first = items[0];
  if (!items.length || !first) return { from: pos, to: pos };
  const defaults = r?.itemDefaults?.editRange;
  let range: { start: LspPosition; end: LspPosition } | undefined;
  if (defaults && "start" in defaults) range = defaults;
  else if (defaults && "insert" in defaults) range = defaults.insert;
  else if (first.textEdit?.range) range = first.textEdit.range;
  else if (first.textEdit?.insert) range = first.textEdit.insert;
  if (!range) {
    const m = /[A-Za-z0-9_$]*$/.exec(docText.slice(Math.max(0, pos - 120), pos));
    const start = pos - (m ? m[0].length : 0);
    return { from: start, to: pos };
  }
  const from = offsetAtLspPosition(docText, range.start.line, range.start.character);
  const to = offsetAtLspPosition(docText, range.end.line, range.end.character);
  return { from: Math.min(from, to), to: Math.max(from, to) };
}

const prefixRe = (items: RawCompletionItem[]) => {
  const prefixes: string[] = [];
  for (let i = 0; i < items.length; i += Math.max(1, Math.ceil(items.length / 50))) {
    const text = lspItemText(items[i]!);
    if (!/^\w/.test(text)) {
      const p = /^[^\w]*/.exec(text)?.[0] ?? "";
      if (p && !prefixes.includes(p)) prefixes.push(p);
    }
  }
  if (!prefixes.length) return /^\w*$/;
  return new RegExp(`^(?:${prefixes.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})?\\w*$`);
};

export function applyMainWithExtras(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number,
  main: string | ReturnType<typeof snippet>,
  extras: { from: number; to: number; text: string }[],
) {
  const changes = extras.map((e) => ({ from: e.from, to: e.to, insert: e.text }));
  const safeExtras = (fromPos: number, toPos: number) =>
    changes.filter((c) => !(c.from < toPos && c.to > fromPos && c.to - c.from > 0));
  if (typeof main === "string") {
    view.dispatch(view.state.update(insertCompletionText(view.state, main, from, to), { changes: safeExtras(from, to) }));
  } else {
    main(
      {
        state: view.state,
        dispatch: (tr) => {
          view.dispatch(view.state.update(tr, { changes: safeExtras(from, to) }));
        },
      },
      completion,
      from,
      to,
    );
  }
}

export function createLspCompletionSource(): CompletionSource {
  const source: CompletionSource = (context: CompletionContext) => {
    const view = context.view;
    if (!view) return null;
    const plugin = LSPPlugin.get(view);
    if (!plugin || !plugin.client.serverCapabilities?.completionProvider) return null;
    const triggerChar = context.state.sliceDoc(context.pos - 1, context.pos);
    const triggers = plugin.client.serverCapabilities?.completionProvider;
    const triggerChars = triggers && typeof triggers === "object" ? triggers.triggerCharacters : undefined;
    let triggerReason: "triggerCharacter" | "invoked" | "identifier" | null = null;
    if (context.explicit) triggerReason = "invoked";
    else if (triggerChars?.includes(triggerChar)) triggerReason = "triggerCharacter";
    else if (/[a-zA-Z_]/.test(triggerChar)) triggerReason = "identifier";
    if (!triggerReason) return null;

    plugin.client.sync();
    const params = {
      position: plugin.toPosition(context.pos),
      textDocument: { uri: plugin.uri },
      context:
        triggerReason === "triggerCharacter"
          ? { triggerKind: 2, triggerCharacter: triggerChar }
          : { triggerKind: 1 },
    };
    context.addEventListener("abort", () => plugin.client.cancelRequest(params));

    return plugin.client
      .request("textDocument/completion", params)
      .then((rawResult) => {
        if (!rawResult) return null;
        const list = (Array.isArray(rawResult) ? { items: rawResult } : rawResult) as {
          items?: RawCompletionItem[];
          isIncomplete?: boolean;
          itemDefaults?: { commitCharacters?: string[]; insertTextFormat?: number };
        };
        const rawItems = list.items ?? [];
        const docText = context.state.doc.toString();
        const { from, to } = completionRange(docText, list, context.pos);
        const defaultCommit = list.itemDefaults?.commitCharacters;

        const options: Completion[] = rawItems.map((item) => {
          const text = lspItemText(item);
          const isSnippet = (item.insertTextFormat ?? list.itemDefaults?.insertTextFormat) === 2;
          const type = completionTypeForKind(item.kind);

          const option: Completion = {
            label: item.label,
            detail: buildDetail(item.detail),
            type,
            sortText: item.sortText,
            commitCharacters: item.commitCharacters && item.commitCharacters !== defaultCommit ? item.commitCharacters : undefined,
          };

          option.info = (completion) =>
            resolveCached(plugin.client, item).then((resolved) => {
              const doc = resolved.documentation ?? item.documentation;
              if (!doc) return null;
              const holder = document.createElement("div");
              holder.className = "cm-lsp-info-doc";
              const content = typeof doc === "string" ? doc : (doc as { value?: string }).value ?? "";
              const isPlain = typeof doc === "object" && (doc as { kind?: string }).kind === "plaintext";
              if (isPlain) holder.textContent = content;
              else holder.innerHTML = plugin.docToHTML(doc as string);
              void completion;
              return holder;
            });

          option.apply = (view, comp, fromNow, toNow) => {
            const mainText = text;
            const applyResolved = (resolved: RawCompletionItem) => {
              const extraLsp = (resolved.additionalTextEdits ?? item.additionalTextEdits ?? []) as RawTextEdit[];
              const pluginNow = LSPPlugin.get(view);
              const syncAndApply = () => {
                const docSnap = view.state.doc.toString();
                const extras = extraLsp.map((e) => ({
                  from: offsetAtLspPosition(docSnap, e.range.start.line, e.range.start.character),
                  to: offsetAtLspPosition(docSnap, e.range.end.line, e.range.end.character),
                  text: e.newText,
                }));
                const mainResolved = lspItemText(resolved);
                if (isSnippet) {
                  const snippetFn = snippet(lspToSnippet(mainResolved));
                  applyMainWithExtras(view, comp, fromNow, toNow, snippetFn, extras);
                } else {
                  applyMainWithExtras(view, comp, fromNow, toNow, mainResolved || mainText, extras);
                }
              };
              if (pluginNow) {
                pluginNow.client.sync();
              }
              syncAndApply();
            };

            const canResolve = !!(plugin.client.serverCapabilities?.completionProvider as { resolveProvider?: boolean } | undefined)?.resolveProvider;
            if (canResolve) {
              const timeout = new Promise<RawCompletionItem>((resolve) => {
                setTimeout(() => resolve(item), 650);
              });
              void Promise.race([resolveCached(plugin.client, item), timeout]).then(applyResolved);
            } else {
              applyResolved(item);
            }
          };

          return option;
        });

        const baseResult = {
          from,
          to,
          options,
          commitCharacters: defaultCommit,
          validFor: list.isIncomplete ? undefined : prefixRe(rawItems),
        };
        return baseResult;
      }, () => null);
  };
  return source;
}

export const backendCompletionFacet = Facet.define<CompletionSource | null, CompletionSource | null>({
  combine: (vals) => vals[0] ?? null,
});

export const completionKeywordsFacet = Facet.define<readonly string[], readonly string[]>({
  combine: (vals) => vals[0] ?? [],
});

const KEYWORDS_COMMON: Record<string, readonly string[]> = {
  typescript: ["const", "let", "var", "function", "return", "if", "else", "for", "while", "import", "export", "from", "async", "await", "class", "interface", "type", "extends", "implements", "new", "typeof", "instanceof", "try", "catch", "finally", "switch", "case", "default", "break", "continue", "throw", "null", "undefined", "true", "false", "void", "never", "unknown", "readonly", "public", "private", "protected", "static", "get", "set"],
  javascript: ["const", "let", "var", "function", "return", "if", "else", "for", "while", "import", "export", "from", "async", "await", "class", "extends", "new", "typeof", "instanceof", "try", "catch", "finally", "switch", "case", "default", "break", "continue", "throw", "null", "undefined", "true", "false"],
  rust: ["fn", "let", "mut", "pub", "use", "mod", "struct", "enum", "impl", "trait", "for", "in", "if", "else", "match", "while", "loop", "return", "break", "continue", "async", "await", "move", "ref", "where", "type", "const", "static", "unsafe", "extern", "crate", "self", "Self", "super", "true", "false"],
  python: ["def", "async", "await", "class", "return", "yield", "from", "import", "as", "if", "elif", "else", "for", "in", "while", "break", "continue", "pass", "with", "try", "except", "finally", "raise", "lambda", "global", "nonlocal", "assert", "del", "not", "and", "or", "is", "None", "True", "False"],
  go: ["package", "import", "func", "return", "var", "const", "type", "struct", "interface", "if", "else", "for", "range", "switch", "case", "default", "defer", "go", "chan", "select", "map", "make", "new", "nil", "true", "false", "break", "continue"],
  rustLikeC: ["int", "char", "float", "double", "void", "long", "short", "unsigned", "signed", "const", "static", "struct", "union", "enum", "typedef", "return", "if", "else", "for", "while", "do", "switch", "case", "break", "continue", "sizeof", "auto", "class", "public", "private", "namespace", "template", "typename", "nullptr", "true", "false", "include", "define"],
};

export function keywordsForLanguageKey(key: string | null): readonly string[] {
  if (!key) return [];
  const lower = key.toLowerCase();
  if (lower.includes("typescript") || lower.includes("tsx") || lower.includes("ts")) return KEYWORDS_COMMON.typescript!;
  if (lower.includes("javascript") || lower.includes("js") || lower.includes("jsx")) return KEYWORDS_COMMON.javascript!;
  if (lower === "rust") return KEYWORDS_COMMON.rust!;
  if (lower === "python") return KEYWORDS_COMMON.python!;
  if (lower === "go") return KEYWORDS_COMMON.go!;
  if (lower === "c" || lower === "cpp" || lower.includes("c++")) return KEYWORDS_COMMON.rustLikeC!;
  if (lower === "json") return ["true", "false", "null"];
  return [];
}

export const localFallbackSource: CompletionSource = (context: CompletionContext) => {
  const keywords = context.state.facet(completionKeywordsFacet);
  const before = context.state.sliceDoc(Math.max(0, context.pos - 80), context.pos);
  const m = /[A-Za-z0-9_$-]+$/.exec(before);
  const prefix = m ? m[0] : "";
  if (!context.explicit && prefix.length === 0) return null;
  const from = context.pos - prefix.length;
  const lower = prefix.toLowerCase();
  const wordResult = completeAnyWord(context) as CompletionResult | null;
  const wordOptions = wordResult?.options ?? [];
  const seen = new Set<string>();
  const options: Completion[] = [];
  for (const kw of keywords) {
    if (kw.toLowerCase().startsWith(lower)) {
      seen.add(kw);
      options.push({ label: kw, type: "keyword" });
    }
  }
  for (const opt of wordOptions) {
    if (options.length >= 80) break;
    if (!seen.has(opt.label)) {
      seen.add(opt.label);
      options.push(opt);
    }
  }
  if (!options.length) return null;
  return { from, options, validFor: /^[\w$-]*$/ };
};

const smartCompletionSource: CompletionSource = async (context: CompletionContext) => {
  const backend = context.state.facet(backendCompletionFacet);
  if (backend) {
    const result = await backend(context);
    if (result && result.options.length > 0) return result;
  }
  return localFallbackSource(context);
};

export function codeCompletionExtension(): Extension {
  return autocompletion({
    override: [smartCompletionSource],
    icons: false,
    addToOptions: [{ render: renderTypeIcon, position: 20 }],
    maxRenderedOptions: 100,
  });
}
