import {
  LSPClient,
  LSPPlugin,
  Workspace,
  findReferencesKeymap,
  formatKeymap,
  hoverTooltips,
  jumpToDefinitionKeymap,
  renameKeymap,
  serverDiagnostics,
  signatureHelp,
  signatureKeymap,
  type Transport,
  type WorkspaceFile,
} from "@codemirror/lsp-client";
import { Text, type ChangeSet, type Extension, type TransactionSpec } from "@codemirror/state";
import { keymap, type EditorView } from "@codemirror/view";
import { lintGutter } from "@codemirror/lint";
import { client } from "~/api/client";
import { subscribeLsp } from "~/state/lspBus";
import { fileUriToRelativePath, pathToFileUri } from "./languages";
import { applyTextEditsToString, editsToChanges, type TextEdit } from "./lspTextEdits";

export { offsetAtLspPosition, applyTextEditsToString } from "./lspTextEdits";
export type { TextEdit } from "./lspTextEdits";

export type LspStatus = "idle" | "starting" | "ready" | "unavailable" | "error";

export interface WorkspaceEditHost {
  cwd: string;
  getViewByUri: (uri: string) => EditorView | null;
  openFileAt: (relPath: string, line?: number, col?: number) => Promise<EditorView | null>;
}

interface WorkspaceEditShape {
  changes?: Record<string, TextEdit[]>;
  documentChanges?: unknown[];
}

interface MutableWorkspaceFile extends WorkspaceFile {
  version: number;
  doc: Text;
}

interface TrackedFile {
  file: MutableWorkspaceFile;
  view: EditorView;
}

function normalizeUri(uri: string): string {
  try {
    return decodeURIComponent(uri).replace(/\\/g, "/");
  } catch {
    return uri.replace(/\\/g, "/");
  }
}

export function uriToFsPath(uri: string): string {
  const stripped = uri.replace(/^file:\/\//i, "");
  let raw = stripped;
  try {
    raw = decodeURIComponent(stripped);
  } catch {
    // Keep raw path when a filename contains a literal '%' sequence.
  }
  return /^\/[a-zA-Z]:\//.test(raw) ? raw.slice(1) : raw;
}

class LuneeWorkspace extends Workspace {
  private byUri = new Map<string, TrackedFile>();
  private versions = new Map<string, number>();

  constructor(
    clientInstance: LSPClient,
    private manager: CmLspManager,
  ) {
    super(clientInstance);
  }

  get files(): WorkspaceFile[] {
    return [...this.byUri.values()].map((entry) => entry.file);
  }

  getFile(uri: string): WorkspaceFile | null {
    const key = normalizeUri(uri);
    for (const [k, entry] of this.byUri) {
      if (normalizeUri(k) === key) return entry.file;
    }
    return null;
  }

  private nextVersion(uri: string): number {
    const next = (this.versions.get(uri) ?? 0) + 1;
    this.versions.set(uri, next);
    return next;
  }

  openFile(uri: string, languageId: string, view: EditorView): void {
    const key = normalizeUri(uri);
    const existing = this.byUri.get(key);
    if (existing && existing.view === view) return;
    const file: MutableWorkspaceFile = {
      uri,
      languageId,
      version: this.nextVersion(uri),
      doc: view.state.doc,
      getView: () => view,
    };
    this.byUri.set(key, { file, view });
    this.client.didOpen(file);
  }

  closeFile(uri: string, view: EditorView): void {
    const key = normalizeUri(uri);
    const entry = this.byUri.get(key);
    if (!entry || entry.view !== view) return;
    this.byUri.delete(key);
    this.client.didClose(uri);
  }

  syncFiles(): { changes: ChangeSet; file: WorkspaceFile; prevDoc: Text }[] {
    const updates: { changes: ChangeSet; file: WorkspaceFile; prevDoc: Text }[] = [];
    for (const { file, view } of this.byUri.values()) {
      const plugin = LSPPlugin.get(view);
      if (!plugin) continue;
      const changes = plugin.unsyncedChanges;
      if (!changes.empty) {
        updates.push({ changes, file, prevDoc: file.doc });
        file.doc = view.state.doc;
        file.version = this.nextVersion(file.uri);
        plugin.clear();
      }
    }
    return updates;
  }

  connected(): void {
    for (const { file } of this.byUri.values()) this.client.didOpen(file);
  }

  async requestFile(uri: string): Promise<WorkspaceFile | null> {
    const open = this.getFile(uri);
    if (open) return open;
    const cwd = this.manager.host.cwd;
    const fsPath = fileUriToRelativePath(uri, cwd) ?? uriToFsPath(uri);
    try {
      const res = await client().request("workspace.readFile", { cwd, path: fsPath, workspaceOnly: false });
      if (res.content.kind !== "text") return null;
      const editorText = Text.of(res.content.text.replace(/\r\n/g, "\n").split("\n"));
      return {
        uri,
        languageId: this.manager.languageIdForUri(uri),
        version: 1,
        doc: editorText,
        getView: () => null,
      };
    } catch {
      return null;
    }
  }

  updateFile(uri: string, update: TransactionSpec): void {
    const file = this.getFile(uri);
    const view = file?.getView() ?? this.manager.host.getViewByUri(normalizeUri(uri));
    if (view) view.dispatch(update);
  }

  displayFile(uri: string): Promise<EditorView | null> {
    const rel = fileUriToRelativePath(uri, this.manager.host.cwd) ?? uriToFsPath(uri);
    return this.manager.host.openFileAt(rel);
  }
}

const EXTRA_CAPABILITIES = {
  workspace: {
    applyEdit: true,
    configuration: true,
    workspaceEdit: { documentChanges: true, failureHandling: "abort" },
  },
  window: { workDoneProgress: true, showDocument: { support: true } },
  textDocument: {
    completion: {
      completionItem: {
        resolveSupport: { properties: ["documentation", "detail", "additionalTextEdits"] },
      },
    },
    codeAction: {
      codeActionLiteralSupport: {
        codeActionKind: {
          valueSet: ["quickfix", "refactor", "refactor.extract", "refactor.inline", "refactor.rewrite", "source", "source.organizeImports", "source.fixAll"],
        },
      },
      isPreferredSupport: true,
      resolveSupport: { properties: ["edit"] },
    },
    inlayHint: { resolveSupport: { properties: ["label", "tooltip"] } },
  },
};

interface Session {
  serverKey: string;
  id: string;
  command: string;
  client: LSPClient;
  sendNotification: (method: string, params: unknown) => void;
  closed: boolean;
  closeTransport: () => void;
}

const REQUEST_TIMEOUT_MS = 20_000;

export class CmLspSessionHandle {
  readonly client: LSPClient;
  readonly serverKey: string;
  private readonly notifyFn: (method: string, params: unknown) => void;

  constructor(serverKey: string, clientInstance: LSPClient, notifyFn: (method: string, params: unknown) => void) {
    this.serverKey = serverKey;
    this.client = clientInstance;
    this.notifyFn = notifyFn;
  }

  plugin(uri: string, languageId: string): Extension {
    return this.client.plugin(uri, languageId);
  }

  didSave(uri: string, text: string): void {
    this.notifyFn("textDocument/didSave", { textDocument: { uri }, text });
  }
}

export class CmLspManager {
  private sessions = new Map<string, Session>();
  private starting = new Map<string, Promise<CmLspSessionHandle | null>>();
  private sanitizers: ((html: string) => string) | null = null;
  constructor(
    public readonly host: WorkspaceEditHost,
    private onStatusChange: (serverKey: string, status: LspStatus, detail?: string) => void,
  ) {}

  languageIdForUri(uri: string): string {
    const rel = fileUriToRelativePath(uri, this.host.cwd) ?? uriToFsPath(uri);
    const ext = rel.split(".").pop()?.toLowerCase();
    const map: Record<string, string> = {
      ts: "typescript", mts: "typescript", cts: "typescript", tsx: "typescriptreact",
      js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascriptreact",
      rs: "rust", py: "python", go: "go", json: "json", jsonc: "jsonc", css: "css", html: "html", yaml: "yaml", yml: "yaml",
    };
    return (ext && map[ext]) || "plaintext";
  }

  getSession(serverKey: string): CmLspSessionHandle | null {
    const existing = this.sessions.get(serverKey);
    if (existing && !existing.closed && existing.client.connected) {
      return new CmLspSessionHandle(serverKey, existing.client, existing.sendNotification);
    }
    return null;
  }

  async ensureSession(serverKey: string): Promise<CmLspSessionHandle | null> {
    const existing = this.sessions.get(serverKey);
    if (existing && !existing.closed && existing.client.connected) {
      return new CmLspSessionHandle(serverKey, existing.client, existing.sendNotification);
    }
    const inflight = this.starting.get(serverKey);
    if (inflight) return inflight;
    const promise = this.startSession(serverKey).finally(() => {
      this.starting.delete(serverKey);
    });
    this.starting.set(serverKey, promise);
    return promise;
  }

  private async startSession(serverKey: string): Promise<CmLspSessionHandle | null> {
    this.onStatusChange(serverKey, "starting");
    if (!this.sanitizers) {
      try {
        const { default: DOMPurify } = await import("dompurify");
        this.sanitizers = (html: string) =>
          DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ["script", "style", "iframe", "object", "embed"] });
      } catch {
        this.sanitizers = (html: string) => html.replace(/</g, "&lt;").replace(/>/g, "&gt;");
      }
    }
    try {
      const started = await client().request("lsp.start", { cwd: this.host.cwd, language: serverKey });
      const handlers = new Set<(raw: string) => void>();
      const manager = this;
      let sendNotification: (method: string, params: unknown) => void = () => undefined;

      const transport: Transport = {
        send: (message: string) => {
          sendQueue = sendQueue.then(async () => {
            if (session.closed) return;
            await client()
              .request("lsp.send", { id: started.id, message })
              .catch(() => undefined);
          });
        },
        subscribe: (handler: (value: string) => void) => {
          handlers.add(handler);
        },
        unsubscribe: (handler: (value: string) => void) => {
          handlers.delete(handler);
        },
      };
      let sendQueue: Promise<void> = Promise.resolve();

      const session: Session = {
        serverKey,
        id: started.id,
        command: started.command,
        client: null as unknown as LSPClient,
        sendNotification: (method, params) => transport.send(JSON.stringify({ jsonrpc: "2.0", method, params })),
        closed: false,
        closeTransport: () => undefined,
      };
      sendNotification = session.sendNotification;

      const respond = (id: string | number, result: unknown) => {
        transport.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
      };

      const handleServerRequest = async (msg: { id: string | number; method: string; params?: unknown }) => {
        try {
          switch (msg.method) {
            case "window/workDoneProgress/create":
            case "client/registerCapability":
            case "client/unregisterCapability":
              respond(msg.id, null);
              return;
            case "workspace/configuration": {
              const items = (msg.params as { items?: unknown[] } | undefined)?.items ?? [];
              respond(msg.id, items.map(() => ({})));
              return;
            }
            case "window/showMessageRequest":
              respond(msg.id, null);
              return;
            case "workspace/applyEdit": {
              const edit = (msg.params as { edit?: WorkspaceEditShape } | undefined)?.edit;
              const applied = edit ? await this.applyWorkspaceEdit(edit) : false;
              respond(msg.id, { applied });
              return;
            }
            case "window/showDocument": {
              const params = msg.params as { uri?: string; selection?: { start?: { line: number } } } | undefined;
              if (params?.uri) {
                const rel = fileUriToRelativePath(params.uri, this.host.cwd) ?? uriToFsPath(params.uri);
                const line = params.selection?.start ? params.selection.start.line + 1 : undefined;
                await this.host.openFileAt(rel, line);
                respond(msg.id, { success: true });
              } else {
                respond(msg.id, { success: false });
              }
              return;
            }
            default:
              respond(msg.id, null);
          }
        } catch (err) {
          transport.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
            }),
          );
        }
      };

      const unsub = subscribeLsp(
        started.id,
        (raw) => {
          if (session.closed) return;
          let msg: { id?: string | number; method?: string; params?: unknown };
          try {
            msg = JSON.parse(raw);
          } catch {
            return;
          }
          if (msg.id !== undefined && msg.method) {
            void handleServerRequest({ id: msg.id, method: msg.method, params: msg.params });
            return;
          }
          for (const h of handlers) h(raw);
        },
        () => {
          if (session.closed) return;
          session.closed = true;
          this.sessions.delete(serverKey);
          session.client.disconnect();
          this.onStatusChange(serverKey, "error", `${started.command} exited`);
        },
      );

      session.closeTransport = () => {
        unsub();
        handlers.clear();
      };

      const lspClient = new LSPClient({
        rootUri: pathToFileUri(this.host.cwd, "").replace(/\/$/, ""),
        timeout: REQUEST_TIMEOUT_MS,
        workspace: (c) => new LuneeWorkspace(c, manager),
        sanitizeHTML: (html) => this.sanitizers!(html),
        extensions: [
          serverDiagnostics(),
          {
            clientCapabilities: EXTRA_CAPABILITIES,
            notificationHandlers: {
              "$/progress": () => true,
            },
            editorExtension: [
              hoverTooltips(),
              signatureHelp(),
              lintGutter(),
              keymap.of([
                ...signatureKeymap,
                ...formatKeymap,
                ...renameKeymap,
                ...jumpToDefinitionKeymap,
                ...findReferencesKeymap,
              ]),
            ],
          },
        ],
      });
      session.client = lspClient;
      this.sessions.set(serverKey, session);

      try {
        lspClient.connect(transport);
        await lspClient.initializing;
      } catch (err) {
        session.closed = true;
        this.sessions.delete(serverKey);
        session.closeTransport();
        lspClient.disconnect();
        void client().request("lsp.close", { id: started.id }).catch(() => undefined);
        throw err;
      }

      if (session.closed) return null;
      this.onStatusChange(serverKey, "ready", started.command);
      return new CmLspSessionHandle(serverKey, lspClient, sendNotification);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const unavailable = /no language server installed/i.test(msg);
      this.onStatusChange(serverKey, unavailable ? "unavailable" : "error", msg);
      return null;
    }
  }

  async applyWorkspaceEdit(edit: WorkspaceEditShape): Promise<boolean> {
    const byUri = new Map<string, TextEdit[]>();
    const pushEdits = (uri: string, edits: TextEdit[] | undefined) => {
      if (!uri || !edits?.length) return;
      const key = normalizeUri(uri);
      byUri.set(key, [...(byUri.get(key) ?? []), ...edits]);
    };
    if (edit.changes) {
      for (const [uri, edits] of Object.entries(edit.changes)) pushEdits(uri, edits);
    }
    for (const op of edit.documentChanges ?? []) {
      if (!op || typeof op !== "object") continue;
      const node = op as {
        kind?: string;
        uri?: string;
        oldUri?: string;
        newUri?: string;
        textDocument?: { uri?: string };
        edits?: TextEdit[];
      };
      if (node.textDocument?.uri && Array.isArray(node.edits)) {
        pushEdits(node.textDocument.uri, node.edits);
      } else if (node.kind === "create" && node.uri) {
        const rel = fileUriToRelativePath(node.uri, this.host.cwd) ?? uriToFsPath(node.uri);
        try {
          await client().request("workspace.createEntry", { cwd: this.host.cwd, path: rel, isDir: false });
        } catch {
          return false;
        }
      } else if (node.kind === "delete" && node.uri) {
        const rel = fileUriToRelativePath(node.uri, this.host.cwd) ?? uriToFsPath(node.uri);
        try {
          await client().request("workspace.deleteEntry", { cwd: this.host.cwd, path: rel });
        } catch {
          return false;
        }
      } else if (node.kind === "rename" && node.oldUri && node.newUri) {
        const fromRel = fileUriToRelativePath(node.oldUri, this.host.cwd) ?? uriToFsPath(node.oldUri);
        const toRel = fileUriToRelativePath(node.newUri, this.host.cwd) ?? uriToFsPath(node.newUri);
        try {
          await client().request("workspace.renameEntry", { cwd: this.host.cwd, from: fromRel, to: toRel });
        } catch {
          return false;
        }
      }
    }

    let allOk = true;
    for (const [normUri, edits] of byUri) {
      const view = this.host.getViewByUri(normUri);
      if (view) {
        const changes = editsToChanges(view.state.doc.toString(), edits);
        if (changes.length) view.dispatch({ changes, userEvent: "change.lsp" });
        continue;
      }
      const fsPath = fileUriToRelativePath(normUri, this.host.cwd) ?? uriToFsPath(normUri);
      try {
        const res = await client().request("workspace.readFile", { cwd: this.host.cwd, path: fsPath, workspaceOnly: false });
        if (res.content.kind !== "text" || res.content.truncated) {
          allOk = false;
          continue;
        }
        const nextText = applyTextEditsToString(res.content.text, edits);
        const wrote = await client().request("workspace.writeFile", {
          cwd: this.host.cwd,
          path: fsPath,
          content: nextText,
          expectedModifiedMs: res.modifiedMs ?? null,
        });
        if (wrote.conflict) allOk = false;
      } catch {
        allOk = false;
      }
    }
    return allOk;
  }

  closeByServerKey(serverKey: string): void {
    for (const [key, session] of [...this.sessions.entries()]) {
      if (key !== serverKey) continue;
      session.closed = true;
      this.sessions.delete(key);
      session.closeTransport();
      try {
        session.client.disconnect();
      } catch {
        // ignore teardown errors
      }
      void client().request("lsp.close", { id: session.id }).catch(() => undefined);
      this.onStatusChange(serverKey, "idle");
    }
  }

  closeAll(): void {
    for (const session of [...this.sessions.values()]) {
      session.closed = true;
      session.closeTransport();
      try {
        session.client.disconnect();
      } catch {
        // ignore teardown disconnect errors
      }
      void client().request("lsp.close", { id: session.id }).catch(() => undefined);
    }
    this.sessions.clear();
    this.starting.clear();
  }
}
