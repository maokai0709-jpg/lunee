import type * as Monaco from "monaco-editor";
import { client } from "~/api/client";
import { subscribeLsp } from "~/state/lspBus";
import { fileUriToRelativePath, pathToFileUri } from "./languages";

type JsonRpcId = number | string;

interface LspDiagnostic {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  severity?: number;
  message: string;
  source?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

export type LspStatus = "idle" | "starting" | "ready" | "unavailable" | "error";

interface Session {
  id: string;
  language: string;
  command: string;
  nextId: number;
  pending: Map<JsonRpcId, PendingRequest>;
  openVersions: Map<string, number>;
  disposables: Monaco.IDisposable[];
  unsub: () => void;
  ready: Promise<void>;
  closed: boolean;
}

function toMarkerSeverity(monaco: typeof Monaco, severity?: number): Monaco.MarkerSeverity {
  if (severity === 1) return monaco.MarkerSeverity.Error;
  if (severity === 2) return monaco.MarkerSeverity.Warning;
  if (severity === 3) return monaco.MarkerSeverity.Info;
  return monaco.MarkerSeverity.Hint;
}

function formatHoverContents(contents: unknown): Monaco.IMarkdownString[] {
  if (!contents) return [];
  if (typeof contents === "string") return [{ value: contents }];
  if (Array.isArray(contents)) return contents.flatMap(formatHoverContents);
  if (typeof contents === "object") {
    const obj = contents as { value?: unknown; language?: unknown; kind?: unknown };
    if (typeof obj.value === "string") {
      if (typeof obj.language === "string") {
        return [{ value: `\`\`\`${obj.language}\n${obj.value}\n\`\`\`` }];
      }
      return [{ value: obj.value }];
    }
  }
  return [];
}

function mapCompletionKind(monaco: typeof Monaco, kind?: number): Monaco.languages.CompletionItemKind {
  switch (kind) {
    case 2:
      return monaco.languages.CompletionItemKind.Method;
    case 3:
      return monaco.languages.CompletionItemKind.Function;
    case 4:
      return monaco.languages.CompletionItemKind.Constructor;
    case 5:
      return monaco.languages.CompletionItemKind.Field;
    case 6:
      return monaco.languages.CompletionItemKind.Variable;
    case 7:
      return monaco.languages.CompletionItemKind.Class;
    case 8:
      return monaco.languages.CompletionItemKind.Interface;
    case 9:
      return monaco.languages.CompletionItemKind.Module;
    case 10:
      return monaco.languages.CompletionItemKind.Property;
    case 14:
      return monaco.languages.CompletionItemKind.Keyword;
    case 15:
      return monaco.languages.CompletionItemKind.Snippet;
    case 22:
      return monaco.languages.CompletionItemKind.Struct;
    default:
      return monaco.languages.CompletionItemKind.Text;
  }
}

export class EditorLspBridge {
  private sessions = new Map<string, Session>();
  private starting = new Map<string, Promise<Session | null>>();
  private pendingOpen = new Map<string, string>();
  private statusListeners = new Set<(language: string, status: LspStatus, detail?: string) => void>();

  constructor(
    private monaco: typeof Monaco,
    private cwd: string,
    private onOpenLocation: (relPath: string, line: number, col: number) => void,
  ) {}

  onStatus(listener: (language: string, status: LspStatus, detail?: string) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private emitStatus(language: string, status: LspStatus, detail?: string) {
    for (const fn of this.statusListeners) fn(language, status, detail);
  }

  async ensureSession(language: string): Promise<Session | null> {
    const existing = this.sessions.get(language);
    if (existing && !existing.closed) return existing;
    const inflight = this.starting.get(language);
    if (inflight) return inflight;

    const promise = this.startSession(language).finally(() => {
      this.starting.delete(language);
    });
    this.starting.set(language, promise);
    return promise;
  }

  private async startSession(language: string): Promise<Session | null> {
    this.emitStatus(language, "starting");
    try {
      const started = await client().request("lsp.start", { cwd: this.cwd, language });
      const pending = new Map<JsonRpcId, PendingRequest>();
      const session: Session = {
        id: started.id,
        language: started.language,
        command: started.command,
        nextId: 1,
        pending,
        openVersions: new Map(),
        disposables: [],
        unsub: () => undefined,
        ready: Promise.resolve(),
        closed: false,
      };

      session.unsub = subscribeLsp(
        started.id,
        (raw) => this.handleMessage(session, raw),
        () => {
          session.closed = true;
          for (const req of session.pending.values()) req.reject(new Error("LSP exited"));
          session.pending.clear();
          this.disposeSessionProviders(session);
          this.sessions.delete(language);
          this.emitStatus(language, "error", `${started.command} exited`);
        },
      );

      this.sessions.set(language, session);
      const rootUri = pathToFileUri(this.cwd, "");
      session.ready = this.request(session, "initialize", {
        processId: null,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: this.cwd.split(/[\\/]/).pop() || "workspace" }],
        capabilities: {
          window: { workDoneProgress: false },
          textDocument: {
            hover: { contentFormat: ["markdown", "plaintext"] },
            completion: { completionItem: { snippetSupport: false } },
            definition: {},
            references: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            rename: { prepareSupport: false },
            signatureHelp: { signatureInformation: { documentationFormat: ["markdown", "plaintext"] } },
            formatting: {},
            publishDiagnostics: {},
          },
        },
      }).then(() => {
        this.notify(session, "initialized", {});
        this.registerProviders(session);
        this.emitStatus(language, "ready", started.command);
      });
      await session.ready;
      return session;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const unavailable = /no language server installed/i.test(msg);
      this.emitStatus(language, unavailable ? "unavailable" : "error", msg);
      return null;
    }
  }

  private handleMessage(session: Session, raw: string) {
    let msg: { id?: JsonRpcId; method?: string; result?: unknown; error?: { message?: string }; params?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.id !== undefined && !msg.method) {
      const pending = session.pending.get(msg.id);
      if (!pending) return;
      session.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message || "LSP error"));
      else pending.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined && msg.method) {
      // Acknowledge server-initiated requests (e.g. window/workDoneProgress/create) so servers never stall.
      this.sendRaw(session, { jsonrpc: "2.0", id: msg.id, result: null });
      return;
    }
    if (msg.method === "textDocument/publishDiagnostics" && msg.params && typeof msg.params === "object") {
      const params = msg.params as { uri?: string; diagnostics?: LspDiagnostic[] };
      if (!params.uri || !Array.isArray(params.diagnostics)) return;
      const model = this.findModelByUri(params.uri);
      if (!model) return;
      const markers: Monaco.editor.IMarkerData[] = params.diagnostics.map((d) => ({
        severity: toMarkerSeverity(this.monaco, d.severity),
        message: d.source ? `[${d.source}] ${d.message}` : d.message,
        startLineNumber: d.range.start.line + 1,
        startColumn: d.range.start.character + 1,
        endLineNumber: d.range.end.line + 1,
        endColumn: d.range.end.character + 1,
      }));
      this.monaco.editor.setModelMarkers(model, `lsp-${session.language}`, markers);
    }
  }

  private findModelByUri(uri: string): Monaco.editor.ITextModel | null {
    const normalize = (u: string) => {
      try {
        return decodeURIComponent(u).toLowerCase();
      } catch {
        return u.toLowerCase();
      }
    };
    const target = normalize(uri);
    for (const model of this.monaco.editor.getModels()) {
      if (normalize(model.uri.toString()) === target) return model;
    }
    return null;
  }

  private sendRaw(session: Session, payload: unknown, onError?: (err: unknown) => void) {
    if (session.closed) {
      onError?.(new Error("LSP closed"));
      return;
    }
    void client()
      .request("lsp.send", { id: session.id, message: JSON.stringify(payload) })
      .catch((err: unknown) => onError?.(err));
  }

  private notify(session: Session, method: string, params: unknown) {
    this.sendRaw(session, { jsonrpc: "2.0", method, params });
  }

  private request(session: Session, method: string, params: unknown): Promise<unknown> {
    if (session.closed) return Promise.reject(new Error("LSP closed"));
    const id = session.nextId++;
    return new Promise((resolve, reject) => {
      session.pending.set(id, { resolve, reject });
      this.sendRaw(session, { jsonrpc: "2.0", id, method, params }, (err) => {
        const entry = session.pending.get(id);
        if (!entry) return;
        session.pending.delete(id);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private docKey(language: string, relPath: string) {
    return `${language}\0${relPath}`;
  }

  async didOpen(language: string, relPath: string, text: string) {
    const key = this.docKey(language, relPath);
    this.pendingOpen.set(key, text);
    const session = await this.ensureSession(language);
    const latest = this.pendingOpen.get(key);
    this.pendingOpen.delete(key);
    if (!session || session.closed || latest === undefined) return;
    const uri = pathToFileUri(this.cwd, relPath);
    if (session.openVersions.has(uri)) return;
    session.openVersions.set(uri, 1);
    this.notify(session, "textDocument/didOpen", {
      textDocument: { uri, languageId: language, version: 1, text: latest },
    });
  }

  didChange(language: string, relPath: string, text: string) {
    const key = this.docKey(language, relPath);
    if (this.pendingOpen.has(key)) {
      this.pendingOpen.set(key, text);
      return;
    }
    const session = this.sessions.get(language);
    if (!session || session.closed) return;
    const uri = pathToFileUri(this.cwd, relPath);
    const prev = session.openVersions.get(uri) ?? 0;
    const next = prev + 1;
    session.openVersions.set(uri, next);
    if (prev === 0) {
      this.notify(session, "textDocument/didOpen", {
        textDocument: { uri, languageId: language, version: next, text },
      });
    } else {
      this.notify(session, "textDocument/didChange", {
        textDocument: { uri, version: next },
        contentChanges: [{ text }],
      });
    }
  }

  didSave(language: string, relPath: string, text: string) {
    const session = this.sessions.get(language);
    if (!session || session.closed) return;
    this.notify(session, "textDocument/didSave", {
      textDocument: { uri: pathToFileUri(this.cwd, relPath) },
      text,
    });
  }

  didClose(language: string, relPath: string) {
    this.pendingOpen.delete(this.docKey(language, relPath));
    const session = this.sessions.get(language);
    if (!session || session.closed) return;
    const uri = pathToFileUri(this.cwd, relPath);
    if (!session.openVersions.delete(uri)) return;
    this.notify(session, "textDocument/didClose", { textDocument: { uri } });
  }

  private registerProviders(session: Session) {
    const lang = session.language;
    const monaco = this.monaco;

    session.disposables.push(
      monaco.languages.registerHoverProvider(lang, {
        provideHover: async (model, position) => {
          if (session.closed) return null;
          try {
            const res = (await this.request(session, "textDocument/hover", {
              textDocument: { uri: model.uri.toString() },
              position: { line: position.lineNumber - 1, character: position.column - 1 },
            })) as { contents?: unknown } | null;
            if (!res?.contents) return null;
            return { contents: formatHoverContents(res.contents) };
          } catch {
            return null;
          }
        },
      }),
    );

    session.disposables.push(
      monaco.languages.registerCompletionItemProvider(lang, {
        triggerCharacters: [".", ":", "/", "<"],
        provideCompletionItems: async (model, position) => {
          if (session.closed) return { suggestions: [] };
          try {
            const res = (await this.request(session, "textDocument/completion", {
              textDocument: { uri: model.uri.toString() },
              position: { line: position.lineNumber - 1, character: position.column - 1 },
            })) as { items?: unknown[] } | unknown[] | null;
            const rawItems = Array.isArray(res) ? res : (res?.items ?? []);
            const word = model.getWordUntilPosition(position);
            const range = {
              startLineNumber: position.lineNumber,
              endLineNumber: position.lineNumber,
              startColumn: word.startColumn,
              endColumn: word.endColumn,
            };
            const suggestions: Monaco.languages.CompletionItem[] = rawItems.slice(0, 100).map((item) => {
              const obj = item as { label: string; kind?: number; detail?: string; insertText?: string };
              return {
                label: obj.label,
                kind: mapCompletionKind(monaco, obj.kind),
                detail: obj.detail,
                insertText: obj.insertText ?? obj.label,
                range,
              };
            });
            return { suggestions };
          } catch {
            return { suggestions: [] };
          }
        },
      }),
    );

    session.disposables.push(
      monaco.languages.registerDefinitionProvider(lang, {
        provideDefinition: async (model, position) => {
          if (session.closed) return null;
          try {
            const res = await this.request(session, "textDocument/definition", {
              textDocument: { uri: model.uri.toString() },
              position: { line: position.lineNumber - 1, character: position.column - 1 },
            });
            const list = Array.isArray(res) ? res : res ? [res] : [];
            const first = list[0] as
              | { uri?: string; targetUri?: string; range?: { start: { line: number; character: number } }; targetSelectionRange?: { start: { line: number; character: number } } }
              | undefined;
            if (!first) return null;
            const targetUri = first.targetUri ?? first.uri;
            const start = first.targetSelectionRange?.start ?? first.range?.start;
            if (!targetUri || !start) return null;
            const rel = fileUriToRelativePath(targetUri, this.cwd);
            if (rel && rel !== fileUriToRelativePath(model.uri.toString(), this.cwd)) {
              this.onOpenLocation(rel, start.line + 1, start.character + 1);
              return null;
            }
            return {
              uri: monaco.Uri.parse(targetUri),
              range: new monaco.Range(start.line + 1, start.character + 1, start.line + 1, start.character + 1),
            };
          } catch {
            return null;
          }
        },
      }),
    );

    session.disposables.push(
      monaco.languages.registerDocumentFormattingEditProvider(lang, {
        provideDocumentFormattingEdits: async (model, options) => {
          if (session.closed) return [];
          try {
            const edits = (await this.request(session, "textDocument/formatting", {
              textDocument: { uri: model.uri.toString() },
              options: { tabSize: options.tabSize, insertSpaces: options.insertSpaces },
            })) as { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }[] | null;
            if (!Array.isArray(edits)) return [];
            return edits.map((edit) => ({
              range: new monaco.Range(
                edit.range.start.line + 1,
                edit.range.start.character + 1,
                edit.range.end.line + 1,
                edit.range.end.character + 1,
              ),
              text: edit.newText,
            }));
          } catch {
            return [];
          }
        },
      }),
    );

    session.disposables.push(
      monaco.languages.registerReferenceProvider(lang, {
        provideReferences: async (model, position, context) => {
          if (session.closed) return [];
          try {
            const res = (await this.request(session, "textDocument/references", {
              textDocument: { uri: model.uri.toString() },
              position: { line: position.lineNumber - 1, character: position.column - 1 },
              context: { includeDeclaration: context.includeDeclaration },
            })) as { uri: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } }[] | null;
            if (!Array.isArray(res)) return [];
            return res.map((loc) => ({
              uri: monaco.Uri.parse(loc.uri),
              range: new monaco.Range(
                loc.range.start.line + 1,
                loc.range.start.character + 1,
                loc.range.end.line + 1,
                loc.range.end.character + 1,
              ),
            }));
          } catch {
            return [];
          }
        },
      }),
    );

    session.disposables.push(
      monaco.languages.registerDocumentSymbolProvider(lang, {
        provideDocumentSymbols: async (model) => {
          if (session.closed) return [];
          try {
            const res = (await this.request(session, "textDocument/documentSymbol", {
              textDocument: { uri: model.uri.toString() },
            })) as Record<string, unknown>[] | null;
            if (!Array.isArray(res)) return [];
            const convertRange = (r: { start: { line: number; character: number }; end: { line: number; character: number } }) =>
              new monaco.Range(r.start.line + 1, r.start.character + 1, r.end.line + 1, r.end.character + 1);
            const mapSym = (sym: Record<string, unknown>): Monaco.languages.DocumentSymbol | null => {
              if (typeof sym.name !== "string") return null;
              const loc = sym.location as { range?: { start: { line: number; character: number }; end: { line: number; character: number } } } | undefined;
              const rawRange = (sym.range ?? loc?.range) as { start: { line: number; character: number }; end: { line: number; character: number } } | undefined;
              if (!rawRange) return null;
              const rawSel = (sym.selectionRange ?? rawRange) as { start: { line: number; character: number }; end: { line: number; character: number } };
              const children = Array.isArray(sym.children)
                ? sym.children.map((c) => mapSym(c as Record<string, unknown>)).filter((c): c is Monaco.languages.DocumentSymbol => c !== null)
                : [];
              return {
                name: sym.name,
                detail: typeof sym.detail === "string" ? sym.detail : "",
                kind: typeof sym.kind === "number" ? (sym.kind as Monaco.languages.SymbolKind) : monaco.languages.SymbolKind.Variable,
                tags: [],
                range: convertRange(rawRange),
                selectionRange: convertRange(rawSel),
                children,
              };
            };
            return res.map(mapSym).filter((s): s is Monaco.languages.DocumentSymbol => s !== null);
          } catch {
            return [];
          }
        },
      }),
    );

    session.disposables.push(
      monaco.languages.registerRenameProvider(lang, {
        provideRenameEdits: async (model, position, newName) => {
          if (session.closed) return undefined;
          try {
            const res = (await this.request(session, "textDocument/rename", {
              textDocument: { uri: model.uri.toString() },
              position: { line: position.lineNumber - 1, character: position.column - 1 },
              newName,
            })) as { changes?: Record<string, { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }[]> } | null;
            if (!res?.changes) return undefined;
            const edits: Monaco.languages.IWorkspaceTextEdit[] = [];
            for (const [uri, list] of Object.entries(res.changes)) {
              for (const edit of list) {
                edits.push({
                  resource: monaco.Uri.parse(uri),
                  textEdit: {
                    range: new monaco.Range(
                      edit.range.start.line + 1,
                      edit.range.start.character + 1,
                      edit.range.end.line + 1,
                      edit.range.end.character + 1,
                    ),
                    text: edit.newText,
                  },
                  versionId: undefined,
                });
              }
            }
            return { edits };
          } catch {
            return undefined;
          }
        },
      }),
    );

    session.disposables.push(
      monaco.languages.registerSignatureHelpProvider(lang, {
        signatureHelpTriggerCharacters: ["(", ","],
        provideSignatureHelp: async (model, position) => {
          if (session.closed) return null;
          try {
            const res = (await this.request(session, "textDocument/signatureHelp", {
              textDocument: { uri: model.uri.toString() },
              position: { line: position.lineNumber - 1, character: position.column - 1 },
            })) as {
              signatures?: { label: string; documentation?: unknown; parameters?: { label: string | [number, number]; documentation?: unknown }[] }[];
              activeSignature?: number;
              activeParameter?: number;
            } | null;
            if (!res?.signatures?.length) return null;
            return {
              value: {
                signatures: res.signatures.map((sig) => ({
                  label: sig.label,
                  parameters: (sig.parameters ?? []).map((p) => ({ label: p.label })),
                })),
                activeSignature: res.activeSignature ?? 0,
                activeParameter: res.activeParameter ?? 0,
              },
              dispose: () => undefined,
            };
          } catch {
            return null;
          }
        },
      }),
    );
  }

  private disposeSessionProviders(session: Session) {
    for (const d of session.disposables) d.dispose();
    session.disposables = [];
  }

  dispose() {
    for (const session of this.sessions.values()) {
      session.closed = true;
      session.unsub();
      this.disposeSessionProviders(session);
      for (const req of session.pending.values()) req.reject(new Error("LSP disposed"));
      session.pending.clear();
      void client().request("lsp.close", { id: session.id }).catch(() => undefined);
    }
    this.sessions.clear();
  }
}
