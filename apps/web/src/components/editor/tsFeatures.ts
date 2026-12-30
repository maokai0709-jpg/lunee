import { snippet, type Completion, type CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { linter } from "@codemirror/lint";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, hoverTooltip, keymap } from "@codemirror/view";
import { applyMainWithExtras, lspToSnippet } from "./lspCompletion";
import { type TsCompletionDetails, type TsCompletionEntry, type TsDiagnosticItem, type TsEngineClient, type TsInlayHintItem, type TsTextChange } from "./tsEngine";
import type { CodeActionProvider, InlayHintProvider } from "./lspWidgets";
import type { SpanTextChange } from "./fileSpanChanges";
import { errorMessage, toast } from "~/state/toast";

interface SessionOptions {
  engine: TsEngineClient;
  absPath: string;
  getView: () => EditorView | null;
  onOpenAtOffset: (fsPath: string, offset: number) => Promise<void>;
  applySpanChanges: (changes: SpanTextChange[]) => Promise<boolean>;
}

interface RawSigResult {
  selectedItemIndex: number;
  argumentIndex: number;
  items: { label: string; params: string[]; doc: string }[];
}

function tsKindToType(kind: string): string {
  const k = kind.toLowerCase();
  if (k.includes("method")) return "method";
  if (k.includes("function") || k.includes("constructor")) return "function";
  if (k.includes("interface")) return "interface";
  if (k.includes("class")) return "class";
  if (k.includes("enum")) return "enum";
  if (k.includes("const")) return "constant";
  if (k.includes("keyword") || k.includes("primitive")) return "keyword";
  if (k.includes("module") || k.includes("namespace") || k.includes("directory")) return "module";
  if (k.includes("type")) return "typeParameter";
  if (k.includes("property") || k.includes("field") || k.includes("getter") || k.includes("setter")) return "property";
  if (k.includes("snippet")) return "snippet";
  if (k.includes("string") || k.includes("var") || k.includes("parameter") || k.includes("let")) return "variable";
  return "text";
}

export class TsFeatureSession {
  private lastDiagSpans: { start: number; length: number; code: number }[] = [];
  private detailsCache = new Map<string, Promise<TsCompletionDetails | null>>();
  private warmTimer: ReturnType<typeof setTimeout> | null = null;
  private sigTimer: ReturnType<typeof setTimeout> | null = null;
  private autoSigTimer: ReturnType<typeof setTimeout> | null = null;
  private popupCleanup: (() => void) | null = null;
  private popups = new Set<HTMLElement>();

  constructor(private opts: SessionOptions) {
    this.scheduleWarm();
  }

  scheduleWarm(delayMs = 300) {
    if (this.warmTimer) clearTimeout(this.warmTimer);
    this.warmTimer = setTimeout(() => {
      const view = this.opts.getView();
      if (view) void this.opts.engine.warmImports(this.opts.absPath, view.state.doc.toString()).catch(() => undefined);
    }, delayMs);
  }

  sync(text: string) {
    this.opts.engine.syncFile(this.opts.absPath, text);
  }

  private syncNow(view: EditorView) {
    this.opts.engine.syncFile(this.opts.absPath, view.state.doc.toString());
  }

  private fetchDetails(view: EditorView, pos: number, entry: TsCompletionEntry): Promise<TsCompletionDetails | null> {
    this.syncNow(view);
    const key = `${entry.name}\0${entry.source ?? ""}\0${pos}`;
    let p = this.detailsCache.get(key);
    if (!p) {
      this.detailsCache.clear();
      p = this.opts.engine
        .request<TsCompletionDetails | null>("completionDetails", {
          fileName: this.opts.absPath,
          position: pos,
          entryName: entry.name,
          source: entry.source,
          data: entry.data,
        }, 6_000)
        .catch(() => null);
      this.detailsCache.set(key, p);
    }
    return p;
  }

  readonly completionSource: CompletionSource = (context: CompletionContext) => {
    const view = context.view;
    if (!view) return null;
    const triggerChar = context.state.sliceDoc(context.pos - 1, context.pos);
    const tsTriggers = [".", '"', "'", "`", "/", "@", "<", "#"];
    if (!context.explicit) {
      const isWord = /[A-Za-z_$]/.test(triggerChar);
      if (!isWord && !tsTriggers.includes(triggerChar)) return null;
    }
    const docText = context.state.doc.toString();
    this.sync(docText);

    return this.opts.engine
      .request<{ isIncomplete: boolean; entries: TsCompletionEntry[] } | null>("completions", {
        fileName: this.opts.absPath,
        position: context.pos,
        explicit: context.explicit,
        triggerCharacter: tsTriggers.includes(triggerChar) ? triggerChar : undefined,
      })
      .then((res) => {
        if (!res || !res.entries.length) return null;
        const first = res.entries[0]!;
        const span = first.replacementSpan;
        let from = context.pos;
        let to = context.pos;
        if (span) {
          from = Math.max(0, Math.min(span.start, docText.length));
          to = Math.max(from, Math.min(span.start + span.length, docText.length));
        } else {
          const m = /[A-Za-z0-9_$]*$/.exec(docText.slice(Math.max(0, context.pos - 80), context.pos));
          from = context.pos - (m ? m[0].length : 0);
        }

        const options: Completion[] = res.entries.map((entry) => {
          const insertRaw = entry.insertText ?? entry.name;
          const label = entry.filterText || entry.name;
          return {
            label,
            type: tsKindToType(entry.kind),
            sortText: entry.sortText || entry.name,
            info: () =>
              this.fetchDetails(view, context.pos, entry).then((details) => {
                if (!details || (!details.doc && !details.detail)) return null;
                const holder = document.createElement("div");
                holder.className = "cm-lsp-info-doc";
                if (details.detail) {
                  const pre = document.createElement("pre");
                  pre.textContent = details.detail;
                  holder.appendChild(pre);
                }
                if (details.doc) {
                  const body = document.createElement("div");
                  body.textContent = details.doc;
                  holder.appendChild(body);
                }
                return holder;
              }),
            apply: (v, comp, fromNow, toNow) => {
              void this.applyTsCompletion(v, comp, fromNow, toNow, entry, insertRaw, span);
            },
          };
        });
        return {
          from,
          to,
          options,
          validFor: res.isIncomplete ? undefined : /^[\w$]*$/,
        };
      })
      .catch(() => null);
  };

  private async applyTsCompletion(
    view: EditorView,
    comp: Completion,
    fromNow: number,
    toNow: number,
    entry: TsCompletionEntry,
    insertRaw: string,
    span?: { start: number; length: number },
  ) {
    const docBefore = view.state.doc.toString();
    const docLen = docBefore.length;
    const from = span ? Math.max(0, Math.min(span.start, docLen)) : fromNow;
    const to = span ? Math.max(from, Math.min(span.start + span.length, docLen)) : toNow;
    const details = await Promise.race([
      this.fetchDetails(view, fromNow, entry),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 700)),
    ]);
    const latestDoc = view.state.doc.toString();
    const docStale = latestDoc !== docBefore;
    const latestLen = latestDoc.length;
    const safeFrom = Math.max(0, Math.min(from, latestLen));
    const safeTo = Math.max(safeFrom, Math.min(to, latestLen));

    const localExtras: { from: number; to: number; text: string }[] = [];
    const crossChanges: SpanTextChange[] = [];
    if (!docStale) {
      for (const ca of details?.codeActions ?? []) {
        for (const fc of ca.changes) {
          const isCurrent = fc.fileName === this.opts.absPath;
          for (const tc of fc.textChanges) {
            if (isCurrent) {
              localExtras.push({
                from: Math.max(0, Math.min(tc.start, latestLen)),
                to: Math.max(0, Math.min(tc.start + tc.length, latestLen)),
                text: tc.newText,
              });
            } else {
              crossChanges.push({ fileName: fc.fileName, start: tc.start, length: tc.length, newText: tc.newText });
            }
          }
        }
      }
    }

    const mainFn = entry.isSnippet ? snippet(lspToSnippet(insertRaw)) : insertRaw || entry.name;
    applyMainWithExtras(view, comp, safeFrom, safeTo, mainFn, localExtras);
    if (crossChanges.length) {
      await this.opts.applySpanChanges(crossChanges);
    }
  }

  readonly codeActionProvider: CodeActionProvider = {
    fetch: async (view) => {
      this.syncNow(view);
      const sel = view.state.selection.main;
      const codes = this.lastDiagSpans
        .filter((d) => d.start <= sel.to && d.start + d.length >= sel.from)
        .map((d) => d.code);
      try {
        const actions = await this.opts.engine.request<{ title: string; kind?: string; changes: { fileName: string; textChanges: TsTextChange[] }[] }[]>("codeActions", {
          fileName: this.opts.absPath,
          start: sel.from,
          end: sel.to,
          errorCodes: codes,
          includeOrganize: true,
        });
        return actions.map((action) => ({
          title: action.title,
          kind: action.kind,
          run: async () => {
            const spans: SpanTextChange[] = [];
            for (const fc of action.changes) {
              for (const tc of fc.textChanges) {
                spans.push({ fileName: fc.fileName, start: tc.start, length: tc.length, newText: tc.newText });
              }
            }
            await this.opts.applySpanChanges(spans);
          },
        }));
      } catch {
        return [];
      }
    },
  };

  readonly inlayHintProvider: InlayHintProvider = {
    fetch: async (view, from, to) => {
      this.syncNow(view);
      const hints = await this.opts.engine.request<TsInlayHintItem[]>("inlayHints", {
        fileName: this.opts.absPath,
        start: from,
        end: to,
      });
      return hints.map((h) => ({
        pos: h.position,
        label: h.text,
        kind: h.kind,
        padLeft: h.padLeft,
        padRight: h.padRight,
      }));
    },
  };

  readonly lintExtension: Extension = linter(
    async (view) => {
      this.syncNow(view);
      const docLen = view.state.doc.length;
      try {
        const res = await this.opts.engine.request<Record<string, (TsDiagnosticItem & { code: number })[]>>(
          "diagnostics",
          { fileNames: [this.opts.absPath] },
          20_000,
        );
        const items = res?.[this.opts.absPath] ?? [];
        this.lastDiagSpans = items.map((d) => ({ start: d.start, length: d.length, code: d.code }));
        return items.map((d) => {
          const from = Math.max(0, Math.min(d.start, docLen));
          const to = Math.max(from, Math.min(d.start + d.length, docLen));
          return {
            from,
            to: to === from ? Math.min(docLen, from + 1) : to,
            severity: d.severity === 1 ? ("error" as const) : d.severity === 2 ? ("warning" as const) : ("info" as const),
            message: d.message,
            source: "ts",
          };
        });
      } catch {
        return [];
      }
    },
    { delay: 450 },
  );

  readonly editorExtensions: Extension[] = [
    this.lintExtension,
    hoverTooltip(async (view, pos, side) => {
      this.syncNow(view);
      try {
        const info = await this.opts.engine.request<{ display: string; doc: string; start: number; length: number } | null>(
          "hover",
          { fileName: this.opts.absPath, position: pos },
          5_000,
        );
        if (!info || !info.display) return null;
        const docLen = view.state.doc.length;
        const start = Math.max(0, Math.min(info.start, docLen));
        const end = Math.max(start, Math.min(info.start + info.length, docLen));
        return {
          pos: start,
          end: end > start ? end : Math.min(docLen, start + 1),
          above: side > 0,
          create: () => {
            const dom = document.createElement("div");
            dom.className = "cm-lsp-info-doc";
            const pre = document.createElement("pre");
            pre.textContent = info.display;
            dom.appendChild(pre);
            if (info.doc) {
              const d = document.createElement("div");
              d.textContent = info.doc;
              dom.appendChild(d);
            }
            return { dom };
          },
        };
      } catch {
        return null;
      }
    }),
    Prec.high(
      keymap.of([
        {
          key: "F12",
          run: (view) => {
            void this.jumpToDefinition(view);
            return true;
          },
        },
        {
          key: "Shift-F12",
          run: (view) => {
            void this.showReferences(view);
            return true;
          },
        },
        {
          key: "F2",
          run: (view) => {
            void this.renameSymbol(view);
            return true;
          },
        },
        {
          key: "Shift-Alt-f",
          run: (view) => {
            void this.formatDocument(view);
            return true;
          },
        },
        {
          key: "Mod-Shift-Space",
          run: (view) => {
            void this.showSignature(view);
            return true;
          },
        },
      ]),
    ),
    signatureAutoPlugin(this),
  ];

  private async jumpToDefinition(view: EditorView) {
    this.syncNow(view);
    const pos = view.state.selection.main.head;
    try {
      const defs = await this.opts.engine.request<{ fileName: string; start: number }[]>("definition", {
        fileName: this.opts.absPath,
        position: pos,
      });
      const first = defs?.[0];
      if (!first) return;
      if (first.fileName === this.opts.absPath) {
        const targetPos = Math.max(0, Math.min(first.start, view.state.doc.length));
        view.dispatch({ selection: { anchor: targetPos }, effects: EditorView.scrollIntoView(targetPos, { y: "center" }) });
      } else {
        await this.opts.onOpenAtOffset(first.fileName, first.start);
      }
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  private async showReferences(view: EditorView) {
    this.syncNow(view);
    const pos = view.state.selection.main.head;
    try {
      const refs = await this.opts.engine.request<{ fileName: string; start: number }[]>("references", {
        fileName: this.opts.absPath,
        position: pos,
      });
      if (!refs?.length) return;
      const coords = view.coordsAtPos(pos);
      if (!coords) return;
      this.openListPopup(
        view,
        refs.map((ref) => {
          let loc = String(ref.start);
          if (ref.fileName === this.opts.absPath) {
            const safePos = Math.max(0, Math.min(ref.start, view.state.doc.length));
            const line = view.state.doc.lineAt(safePos);
            loc = `${line.number}:${safePos - line.from + 1}`;
          }
          return {
            title: `${shortenPath(ref.fileName)}  ·  ${loc}`,
            run: async () => this.opts.onOpenAtOffset(ref.fileName, ref.start),
          };
        }),
        { left: coords.left, top: coords.top, bottom: coords.bottom },
      );
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  private async renameSymbol(view: EditorView) {
    this.syncNow(view);
    const head = view.state.selection.main.head;
    const wordRange = view.state.wordAt(head);
    const initial = wordRange ? view.state.sliceDoc(wordRange.from, wordRange.to) : "";
    const coords = view.coordsAtPos(head);
    if (!coords) return;

    this.closePopups();
    const box = document.createElement("div");
    box.className = "cm-lsp-menu cm-ts-rename-box";
    const input = document.createElement("input");
    input.type = "text";
    input.value = initial;
    input.className = "cm-ts-rename-input";
    input.setAttribute("aria-label", "New symbol name");
    box.appendChild(input);
    box.style.left = `${Math.max(8, Math.min(coords.left, window.innerWidth - 280))}px`;
    box.style.top = `${coords.bottom + 6}px`;
    document.body.appendChild(box);
    this.trackPopup(box);
    input.focus();
    input.select();

    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        this.closePopups();
        view.focus();
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        ev.stopPropagation();
        const nextName = input.value.trim();
        this.closePopups();
        if (!nextName || nextName === initial) return;
        void this.performRename(view, nextName);
      }
    };
    input.addEventListener("keydown", onKey, true);
    this.popupCleanup = () => input.removeEventListener("keydown", onKey, true);
  }

  private async performRename(view: EditorView, newName: string) {
    this.syncNow(view);
    try {
      const res = await this.opts.engine.request<
        | { error: string }
        | { locations: { fileName: string; start: number; length: number; prefixText?: string; suffixText?: string }[] }
      >("renameLocations", {
        fileName: this.opts.absPath,
        position: view.state.selection.main.head,
      });
      if (!res || "error" in res) {
        if (res && "error" in res && res.error) toast.error(res.error);
        return;
      }
      const spans: SpanTextChange[] = res.locations.map((l) => ({
        fileName: l.fileName,
        start: l.start,
        length: l.length,
        newText: `${l.prefixText ?? ""}${newName}${l.suffixText ?? ""}`,
      }));
      await this.opts.applySpanChanges(spans);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  private async formatDocument(view: EditorView) {
    this.syncNow(view);
    try {
      const edits = await this.opts.engine.request<TsTextChange[]>("format", { fileName: this.opts.absPath });
      if (!edits?.length) return;
      const docLen = view.state.doc.length;
      const changes = edits
        .map((e) => ({
          from: Math.max(0, Math.min(e.start, docLen)),
          to: Math.max(0, Math.min(e.start + e.length, docLen)),
          insert: e.newText,
        }))
        .sort((a, b) => b.from - a.from);
      view.dispatch({ changes, userEvent: "format" });
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async showSignature(view: EditorView) {
    this.syncNow(view);
    const pos = view.state.selection.main.head;
    try {
      const res = await this.opts.engine.request<RawSigResult | null>("signatureHelp", {
        fileName: this.opts.absPath,
        position: pos,
      });
      if (!res || !res.items.length) return;
      this.renderSignaturePopup(view, res, pos);
    } catch {
      // signature help is best-effort
    }
  }

  private renderSignaturePopup(view: EditorView, res: RawSigResult, pos: number) {
    this.closePopups();
    const box = document.createElement("div");
    box.className = "cm-lsp-menu cm-ts-signature-box";
    box.textContent = "";
    const idx = Math.max(0, Math.min(res.selectedItemIndex || 0, res.items.length - 1));
    const item = res.items[idx]!;

    const line = document.createElement("div");
    line.className = "cm-ts-sig-line";
    const activeParam = item.params[res.argumentIndex];
    if (activeParam && item.label.includes(activeParam)) {
      const i = item.label.indexOf(activeParam);
      line.appendChild(document.createTextNode(item.label.slice(0, i)));
      const strong = document.createElement("strong");
      strong.textContent = activeParam;
      line.appendChild(strong);
      line.appendChild(document.createTextNode(item.label.slice(i + activeParam.length)));
    } else {
      line.textContent = item.label;
    }
    box.appendChild(line);
    if (item.doc) {
      const d = document.createElement("div");
      d.className = "cm-ts-sig-doc";
      d.textContent = item.doc;
      box.appendChild(d);
    }

    const coords = view.coordsAtPos(pos);
    if (!coords) return;
    box.style.left = `${Math.max(8, Math.min(coords.left, window.innerWidth - 420))}px`;
    box.style.bottom = `${Math.max(8, window.innerHeight - coords.top + 6)}px`;
    document.body.appendChild(box);
    this.trackPopup(box);
    this.sigTimer = setTimeout(() => {
      this.sigTimer = null;
      if (this.popups.has(box)) this.closePopups();
    }, 8000);
  }

  private openListPopup(
    _view: EditorView,
    items: { title: string; run: () => Promise<void> }[],
    anchor: { left: number; top: number; bottom: number },
  ) {
    this.closePopups();
    const box = document.createElement("div");
    box.className = "cm-lsp-menu";
    for (const item of items.slice(0, 80)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cm-lsp-menu-item";
      const label = document.createElement("span");
      label.className = "cm-lsp-menu-label";
      label.textContent = item.title;
      btn.appendChild(label);
      btn.addEventListener("click", () => {
        this.closePopups();
        void item.run();
      });
      box.appendChild(btn);
    }
    box.style.left = `${Math.max(8, Math.min(anchor.left, window.innerWidth - 380))}px`;
    box.style.top = `${anchor.bottom + 6}px`;
    document.body.appendChild(box);
    this.trackPopup(box);
  }

  private onWindowEscape = (ev: KeyboardEvent) => {
    if (ev.key === "Escape" && this.popups.size > 0) {
      ev.preventDefault();
      ev.stopPropagation();
      this.closePopups();
    }
  };

  closePopups() {
    if (this.sigTimer) {
      clearTimeout(this.sigTimer);
      this.sigTimer = null;
    }
    if (this.popupCleanup) {
      this.popupCleanup();
      this.popupCleanup = null;
    }
    if (this.popups.size === 0) return;
    for (const el of this.popups) el.remove();
    this.popups.clear();
    window.removeEventListener("keydown", this.onWindowEscape, true);
  }

  private trackPopup(el: HTMLElement) {
    if (this.popups.size === 0) window.addEventListener("keydown", this.onWindowEscape, true);
    this.popups.add(el);
  }

  scheduleSignature(view: EditorView) {
    if (this.autoSigTimer) clearTimeout(this.autoSigTimer);
    this.autoSigTimer = setTimeout(() => {
      this.autoSigTimer = null;
      void this.showSignature(view);
    }, 60);
  }

  cancelScheduledSignature() {
    if (this.autoSigTimer) {
      clearTimeout(this.autoSigTimer);
      this.autoSigTimer = null;
    }
  }

  dispose() {
    if (this.warmTimer) clearTimeout(this.warmTimer);
    this.cancelScheduledSignature();
    this.closePopups();
  }
}

function shortenPath(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/");
  return parts.slice(-3).join("/");
}

function signatureAutoPlugin(session: TsFeatureSession) {
  return EditorView.updateListener.of((u) => {
    if (!u.docChanged) return;
    for (const tr of u.transactions) {
      if (tr.isUserEvent("input.type")) {
        const typed = u.state.doc.sliceString(Math.max(0, u.state.selection.main.head - 1), u.state.selection.main.head);
        if (typed === "(" || typed === ",") {
          session.scheduleSignature(u.view);
        } else if (typed === ")") {
          session.cancelScheduledSignature();
          session.closePopups();
        }
      }
    }
  });
}
