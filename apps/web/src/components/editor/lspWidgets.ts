import { Decoration, EditorView, GutterMarker, ViewPlugin, WidgetType, gutter, keymap, type ViewUpdate } from "@codemirror/view";
import { Facet, Prec, StateEffect, StateField, type Extension, type Range } from "@codemirror/state";
import { LSPPlugin } from "@codemirror/lsp-client";
import { errorMessage, toast } from "~/state/toast";

export interface CodeActionMenuItem {
  title: string;
  kind?: string;
  isPreferred?: boolean;
  run: (view: EditorView) => Promise<void>;
}

export interface CodeActionProvider {
  fetch: (view: EditorView) => Promise<CodeActionMenuItem[]>;
}

export interface InlayHintRenderItem {
  pos: number;
  label: string;
  kind?: number;
  tooltip?: string;
  padLeft?: boolean;
  padRight?: boolean;
}

export interface InlayHintProvider {
  fetch: (view: EditorView, from: number, to: number) => Promise<InlayHintRenderItem[]>;
}

interface CodeActionFieldValue {
  lineFrom: number;
  items: CodeActionMenuItem[];
}

const setCodeActions = StateEffect.define<CodeActionFieldValue | null>();

const codeActionField = StateField.define<CodeActionFieldValue | null>({
  create: () => null,
  update(field, tr) {
    if (tr.docChanged) return null;
    for (const e of tr.effects) {
      if (e.is(setCodeActions)) return e.value;
    }
    return field;
  },
});

const codeActionProviderFacet = Facet.define<CodeActionProvider | null, CodeActionProvider | null>({
  combine: (vals) => vals[0] ?? null,
});

class BulbMarker extends GutterMarker {
  eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-lsp-bulb";
    btn.setAttribute("aria-label", "Code actions");
    btn.innerHTML =
      '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5.2 11.2h5.6M6 13.4h4M4.8 7.4a3.2 3.2 0 1 1 6.4 0c0 1.2-.8 2-1.2 2.7H6c-.4-.7-1.2-1.5-1.2-2.7Z"/></svg>';
    return btn;
  }
}

const bulbMarker = new BulbMarker();

function kindShortLabel(kind?: string): string {
  if (!kind) return "";
  const seg = kind.split(".").pop() ?? kind;
  return seg.length > 12 ? seg.slice(0, 12) : seg;
}

function runItem(view: EditorView, item: CodeActionMenuItem) {
  void item.run(view).catch((err: unknown) => {
    toast.error(errorMessage(err));
  });
}

let closeActiveMenu: (() => void) | null = null;

function openCodeActionMenu(
  view: EditorView,
  itemsData: CodeActionMenuItem[],
  anchorRect: { left: number; top: number; bottom: number },
): void {
  if (!itemsData.length) return;
  closeActiveMenu?.();
  const menu = document.createElement("div");
  menu.className = "cm-lsp-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Code actions");

  let selected = 0;
  const buttons: HTMLButtonElement[] = [];

  const highlight = (index: number) => {
    selected = (index + buttons.length) % buttons.length;
    buttons.forEach((el, i) => {
      el.classList.toggle("is-active", i === selected);
      if (i === selected) el.setAttribute("aria-selected", "true");
      else el.removeAttribute("aria-selected");
    });
    buttons[selected]?.scrollIntoView({ block: "nearest" });
  };

  const execute = (item: CodeActionMenuItem) => {
    close();
    runItem(view, item);
  };

  itemsData.forEach((action) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "cm-lsp-menu-item";
    item.setAttribute("role", "menuitem");
    const label = document.createElement("span");
    label.className = "cm-lsp-menu-label";
    label.textContent = action.title;
    item.appendChild(label);
    const tagText = kindShortLabel(action.kind);
    if (tagText) {
      const tag = document.createElement("span");
      tag.className = "cm-lsp-menu-kind";
      tag.textContent = tagText;
      item.appendChild(tag);
    }
    item.addEventListener("mouseenter", () => highlight(buttons.indexOf(item)));
    item.addEventListener("click", () => execute(action));
    buttons.push(item);
    menu.appendChild(item);
  });
  highlight(0);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      highlight(selected + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      highlight(selected - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const item = itemsData[selected];
      if (item) execute(item);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      view.focus();
    }
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.target instanceof Node && !menu.contains(event.target)) close();
  };

  const onScrollOrBlur = () => close();

  function close() {
    if (!closeActiveMenu) return;
    closeActiveMenu = null;
    menu.remove();
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("resize", onScrollOrBlur);
    window.removeEventListener("blur", onScrollOrBlur);
    view.scrollDOM.removeEventListener("scroll", onScrollOrBlur);
  }
  closeActiveMenu = close;

  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("resize", onScrollOrBlur);
  window.addEventListener("blur", onScrollOrBlur);
  view.scrollDOM.addEventListener("scroll", onScrollOrBlur);

  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(anchorRect.left, window.innerWidth - rect.width - 8));
  const openUp = anchorRect.bottom + rect.height + 8 > window.innerHeight && anchorRect.top - rect.height - 8 > 0;
  menu.style.left = `${left}px`;
  menu.style.top = `${openUp ? anchorRect.top - rect.height - 4 : anchorRect.bottom + 4}px`;
}

function triggerMenuAtCursor(view: EditorView, provider: CodeActionProvider): boolean {
  const fieldVal = view.state.field(codeActionField, false);
  const pos = view.state.selection.main.head;
  const coords = view.coordsAtPos(pos);
  if (!coords) return false;
  const anchor = { left: coords.left, top: coords.top, bottom: coords.bottom };
  if (fieldVal?.items.length) {
    openCodeActionMenu(view, fieldVal.items, anchor);
    return true;
  }
  void provider.fetch(view).then((items) => {
    if (items.length && view.dom.isConnected) openCodeActionMenu(view, items, anchor);
  });
  return true;
}

const codeActionPlugin = ViewPlugin.fromClass(
  class {
    timer: ReturnType<typeof setTimeout> | null = null;
    seq = 0;

    constructor(private view: EditorView) {
      this.schedule();
    }

    schedule() {
      if (this.timer) clearTimeout(this.timer);
      const mySeq = ++this.seq;
      this.timer = setTimeout(() => {
        void this.run(mySeq);
      }, 280);
    }

    async run(mySeq: number) {
      const provider = this.view.state.facet(codeActionProviderFacet);
      if (!provider) return;
      const fieldNow = this.view.state.field(codeActionField, false);
      if (mySeq !== this.seq) return;
      const items = await provider.fetch(this.view);
      if (mySeq !== this.seq || !this.view.dom.isConnected) return;
      const head = Math.min(this.view.state.selection.main.head, this.view.state.doc.length);
      const curLine = this.view.state.doc.lineAt(head);
      if (items.length === 0 && !fieldNow) return;
      this.view.dispatch({
        effects: setCodeActions.of(items.length ? { lineFrom: curLine.from, items } : null),
      });
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.focusChanged) this.schedule();
    }

    destroy() {
      if (this.timer) clearTimeout(this.timer);
      this.seq++;
      closeActiveMenu?.();
    }
  },
);

const codeActionGutter = gutter({
  class: "cm-lsp-codeaction-gutter",
  lineMarker(view, line) {
    const fieldVal = view.state.field(codeActionField, false);
    if (!fieldVal || fieldVal.lineFrom !== line.from || !fieldVal.items.length) return null;
    return bulbMarker;
  },
  lineMarkerChange(update) {
    return (
      update.docChanged ||
      update.selectionSet ||
      update.transactions.some((tr) => tr.effects.some((e) => e.is(setCodeActions)))
    );
  },
  domEventHandlers: {
    mousedown(view, line, event) {
      const fieldVal = view.state.field(codeActionField, false);
      if (!fieldVal || fieldVal.lineFrom !== line.from || !fieldVal.items.length) return false;
      event.preventDefault();
      const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
      const rect = target?.getBoundingClientRect() ?? view.coordsAtPos(line.from);
      if (rect) openCodeActionMenu(view, fieldVal.items, rect);
      return true;
    },
  },
});

export function codeActionsExtension(provider: CodeActionProvider | null): Extension {
  return [
    codeActionField,
    codeActionProviderFacet.of(provider),
    ...(provider
      ? [
          codeActionGutter,
          codeActionPlugin,
          Prec.high(
            keymap.of([
              {
                key: "Mod-.",
                run: (view) => {
                  const fn = view.state.facet(codeActionProviderFacet);
                  return fn ? triggerMenuAtCursor(view, fn) : false;
                },
              },
            ]),
          ),
        ]
      : []),
  ];
}

export type ApplyLspEditFn = (edit: unknown) => Promise<boolean>;

interface RawCodeAction {
  title: string;
  kind?: string;
  isPreferred?: boolean;
  edit?: unknown;
  command?: string | { command: string; arguments?: unknown[] };
  [key: string]: unknown;
}

async function fetchLspActions(view: EditorView): Promise<RawCodeAction[]> {
  const plugin = LSPPlugin.get(view);
  if (!plugin || !plugin.client.serverCapabilities?.codeActionProvider) return [];
  const docRef = view.state.doc;
  plugin.client.sync();
  const sel = view.state.selection.main;
  try {
    const res = (await plugin.client.request("textDocument/codeAction", {
      textDocument: { uri: plugin.uri },
      range: { start: plugin.toPosition(sel.from, docRef), end: plugin.toPosition(sel.to, docRef) },
      context: { diagnostics: [] as unknown[] },
    })) as (RawCodeAction | null)[] | null;
    if (!Array.isArray(res)) return [];
    return res
      .filter((a): a is RawCodeAction => !!a && typeof a.title === "string")
      .sort((a, b) => Number(!!b.isPreferred) - Number(!!a.isPreferred));
  } catch {
    return [];
  }
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) out[k] = sortJsonValue(v);
    return out;
  }
  return value;
}

export function sortJsonText(text: string): string {
  const parsed: unknown = JSON.parse(text);
  const indentMatch = /^\s+/m.exec(text);
  const indent = indentMatch ? (indentMatch[0].startsWith("\t") ? "\t" : indentMatch[0].length) : 2;
  const trailingNewline = text.endsWith("\n") ? "\n" : "";
  return JSON.stringify(sortJsonValue(parsed), null, indent) + trailingNewline;
}

export function lspCodeActionProvider(applyEdit: ApplyLspEditFn): CodeActionProvider {
  return {
    fetch: async (view) => {
      const raw = await fetchLspActions(view);
      return raw.map((action) => ({
        title: action.title,
        kind: action.kind,
        isPreferred: action.isPreferred,
        run: async (v) => {
          const plugin = LSPPlugin.get(v);
          if (!plugin) return;
          plugin.client.sync();
          let resolved = action;
          const provider = plugin.client.serverCapabilities?.codeActionProvider;
          if (!action.edit && provider && typeof provider === "object" && provider.resolveProvider) {
            resolved = (await plugin.client.request("codeAction/resolve", action)) as RawCodeAction;
          }
          if (resolved.edit) await applyEdit(resolved.edit);
          const cmd = resolved.command;
          const payload =
            typeof cmd === "string"
              ? { command: cmd, arguments: [] as unknown[] }
              : cmd && typeof cmd === "object"
                ? { command: cmd.command, arguments: cmd.arguments ?? [] }
                : null;
          if (!payload?.command) return;
          if (payload.command === "json.sort") {
            const current = v.state.doc.toString();
            const next = sortJsonText(current);
            if (next !== current) {
              v.dispatch({
                changes: { from: 0, to: current.length, insert: next },
                userEvent: "input.format",
              });
            }
            return;
          }
          const supported = plugin.client.serverCapabilities?.executeCommandProvider?.commands;
          if (!Array.isArray(supported) || !supported.includes(payload.command)) {
            toast.info(`Command not supported: ${payload.command}`);
            return;
          }
          await plugin.client.request("workspace/executeCommand", payload);
        },
      }));
    },
  };
}

class InlayHintWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly kind: number | undefined,
    readonly tooltip: string,
    readonly padLeft: boolean,
    readonly padRight: boolean,
  ) {
    super();
  }

  eq(other: InlayHintWidget): boolean {
    return (
      this.label === other.label &&
      this.kind === other.kind &&
      this.tooltip === other.tooltip &&
      this.padLeft === other.padLeft &&
      this.padRight === other.padRight
    );
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-inlay-hint";
    if (this.kind) span.dataset.kind = String(this.kind);
    span.textContent = this.label;
    if (this.tooltip) span.title = this.tooltip;
    if (this.padLeft) span.style.marginLeft = "0.28em";
    if (this.padRight) span.style.marginRight = "0.28em";
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function makeInlayHintsPlugin() {
  return ViewPlugin.fromClass(
    class {
      decorations = Decoration.none;
      timer: ReturnType<typeof setTimeout> | null = null;
      seq = 0;

      constructor(private view: EditorView) {
        this.schedule();
      }

      schedule() {
        if (this.timer) clearTimeout(this.timer);
        const mySeq = ++this.seq;
        this.timer = setTimeout(() => {
          void this.fetchHints(mySeq);
        }, 180);
      }

      async fetchHints(mySeq: number) {
        const provider = this.view.state.facet(inlayHintProviderFacet);
        if (!provider) {
          this.setDecorations(Decoration.none);
          return;
        }
        const ranges = this.view.visibleRanges;
        if (!ranges.length) return;
        const from = Math.max(0, ranges[0]!.from - 200);
        const to = Math.min(this.view.state.doc.length, ranges[ranges.length - 1]!.to + 200);
        const docRef = this.view.state.doc;
        let items: InlayHintRenderItem[] = [];
        try {
          items = await provider.fetch(this.view, from, to);
        } catch {
          return;
        }
        if (mySeq !== this.seq || this.view.state.doc !== docRef || !this.view.dom.isConnected) return;
        const widgets: Range<Decoration>[] = [];
        for (const hint of items) {
          const pos = Math.max(0, Math.min(hint.pos, docRef.length));
          if (!hint.label) continue;
          widgets.push(
            Decoration.widget({
              widget: new InlayHintWidget(hint.label, hint.kind, hint.tooltip ?? "", !!hint.padLeft, !!hint.padRight),
              inline: true,
            }).range(pos),
          );
        }
        this.setDecorations(widgets.length ? Decoration.set(widgets, true) : Decoration.none);
      }

      setDecorations(next: typeof this.decorations) {
        this.decorations = next;
        this.view.dispatch({});
      }

      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) this.schedule();
        if (update.docChanged && this.decorations !== Decoration.none) {
          this.decorations = this.decorations.map(update.changes);
        }
      }

      destroy() {
        if (this.timer) clearTimeout(this.timer);
        this.seq++;
      }
    },
    { decorations: (v) => v.decorations },
  );
}

const inlayHintProviderFacet = Facet.define<InlayHintProvider | null, InlayHintProvider | null>({
  combine: (vals) => vals[0] ?? null,
});

export function inlayHintsExtension(provider: InlayHintProvider | null): Extension {
  return [inlayHintProviderFacet.of(provider), ...(provider ? [makeInlayHintsPlugin()] : [])];
}

interface RawLspHint {
  position: { line: number; character: number };
  label: string | { value: string; tooltip?: unknown }[];
  kind?: number;
  tooltip?: string | { value?: string };
  paddingLeft?: boolean;
  paddingRight?: boolean;
}

export function lspInlayHintProvider(): InlayHintProvider {
  return {
    fetch: async (view, from, to) => {
      const plugin = LSPPlugin.get(view);
      if (!plugin || !plugin.client.serverCapabilities?.inlayHintProvider) return [];
      const docRef = view.state.doc;
      plugin.client.sync();
      const res = (await plugin.client.request("textDocument/inlayHint", {
        textDocument: { uri: plugin.uri },
        range: { start: plugin.toPosition(from, docRef), end: plugin.toPosition(to, docRef) },
      })) as RawLspHint[] | null;
      if (!Array.isArray(res)) return [];
      const out: InlayHintRenderItem[] = [];
      for (const hint of res) {
        const pos = plugin.fromPosition(hint.position, docRef);
        const label =
          typeof hint.label === "string" ? hint.label : Array.isArray(hint.label) ? hint.label.map((p) => p.value ?? "").join("") : "";
        const tooltip =
          typeof hint.tooltip === "string"
            ? hint.tooltip
            : hint.tooltip && typeof hint.tooltip.value === "string"
              ? hint.tooltip.value
              : "";
        if (label) out.push({ pos, label, kind: hint.kind, tooltip, padLeft: hint.paddingLeft, padRight: hint.paddingRight });
      }
      return out;
    },
  };
}
