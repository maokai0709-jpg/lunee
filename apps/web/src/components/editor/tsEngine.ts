import { client } from "~/api/client";
import {
  candidateModulePaths,
  dirnameOf,
  extractImportSpecifiers,
  extractReferencePaths,
  isCodeFile,
  joinPath,
  normalizeVirtualPath,
  resolveTsconfigAlias,
  typesEntryFromPackageJson,
  type PackageJsonShape,
} from "./tsPath";

export interface TsCompletionEntry {
  name: string;
  kind: string;
  kindModifiers: string;
  sortText: string;
  insertText?: string;
  filterText?: string;
  isSnippet?: boolean;
  replacementSpan?: { start: number; length: number };
  source?: string;
  hasAction?: boolean;
  data?: unknown;
}

export interface TsTextChange {
  start: number;
  length: number;
  newText: string;
}

export interface TsFileChanges {
  fileName: string;
  isNewFile?: boolean;
  textChanges: TsTextChange[];
}

export interface TsCodeAction {
  description: string;
  changes: TsFileChanges[];
}

export interface TsCompletionDetails {
  detail: string;
  doc: string;
  codeActions: TsCodeAction[];
}

export interface TsDiagnosticItem {
  start: number;
  length: number;
  message: string;
  severity: number;
}

export interface TsInlayHintItem {
  position: number;
  text: string;
  kind: number;
  padLeft: boolean;
  padRight: boolean;
}

export function isTsLanguagePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return /\.(?:tsx?|mts|cts|jsx?|mjs|cjs)$/.test(lower);
}

export function toFsPath(cwd: string, relOrAbs: string): string {
  if (/^(?:[A-Za-z]:[\\/]|\/)/.test(relOrAbs)) return normalizeVirtualPath(relOrAbs);
  return normalizeVirtualPath(`${cwd.replace(/\\/g, "/").replace(/\/+$/, "")}/${relOrAbs}`);
}

interface PendingReq {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_EXTERNAL_FILES = 700;
const MAX_WARM_FILES_PER_PASS = 160;

/** Strips `//`, `/* ... *\/`, and trailing commas from JSONC while leaving string literals intact. */
function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n") i++;
      if (i < input.length) out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i++;
    } else {
      out += ch;
    }
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

export class TsEngineClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, PendingReq>();
  private knownExternal = new Map<string, string>();
  private externalOrder: string[] = [];
  private warmedSpecs = new Set<string>();
  private warmInflight: Promise<void> | null = null;
  private tsconfigLoaded = false;
  private tsconfigBaseUrl: string | undefined;
  private tsconfigPaths: Record<string, string[]> | undefined;
  private closed = false;

  constructor(
    private cwd: string,
    private onApplySpanChanges: (changes: { fileName: string; start: number; length: number; newText: string }[]) => Promise<unknown>,
  ) {
    this.worker = new Worker(new URL("./tsWorker.ts", import.meta.url), { type: "module" });
    this.worker.postMessage({ method: "setProjectRoot", payload: { root: normalizeVirtualPath(cwd) } });
    this.worker.onmessage = (ev: MessageEvent) => {
      const data = ev.data as { id?: number; result?: unknown; error?: string };
      if (data.id === undefined) return;
      const entry = this.pending.get(data.id);
      if (!entry) return;
      this.pending.delete(data.id);
      clearTimeout(entry.timer);
      if (data.error) entry.reject(new Error(data.error));
      else entry.resolve(data.result);
    };
    this.worker.onerror = (err) => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(err.message || "TS worker error"));
      }
      this.pending.clear();
    };
  }

  request<T>(method: string, payload?: Record<string, unknown>, timeoutMs = 25_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error("TS engine closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("TS language service request timed out"));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      this.worker.postMessage({ id, method, payload: payload ?? {} });
    });
  }

  syncFile(fileName: string, text: string): void {
    if (this.closed) return;
    this.worker.postMessage({ method: "syncFile", payload: { fileName: normalizeVirtualPath(fileName), text } });
  }

  async applyTsChanges(changes: { fileName: string; start: number; length: number; newText: string }[]): Promise<void> {
    await this.onApplySpanChanges(changes);
  }

  async loadTsconfigOnce(): Promise<void> {
    if (this.tsconfigLoaded) return;
    this.tsconfigLoaded = true;
    try {
      const res = await client().request("workspace.readFile", {
        cwd: this.cwd,
        path: `${this.cwd.replace(/\\/g, "/").replace(/\/+$/, "")}/tsconfig.json`,
        workspaceOnly: false,
      });
      if (res.content.kind === "text") {
        const cleaned = stripJsonComments(res.content.text);
        const json = JSON.parse(cleaned) as { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } };
        this.tsconfigBaseUrl = json.compilerOptions?.baseUrl;
        this.tsconfigPaths = json.compilerOptions?.paths;
        if (this.tsconfigPaths || this.tsconfigBaseUrl) {
          const baseDir = dirnameOf(`${this.cwd}/tsconfig.json`);
          this.worker.postMessage({
            method: "setCompilerOptions",
            payload: {
              baseUrl: this.tsconfigBaseUrl ? joinPath(baseDir, this.tsconfigBaseUrl) : undefined,
              paths: this.tsconfigPaths,
            },
          });
        }
      }
    } catch {
      // project without tsconfig.json
    }
  }

  private async readVirtualFile(absPath: string): Promise<string | undefined> {
    const norm = normalizeVirtualPath(absPath);
    if (this.knownExternal.has(norm)) return this.knownExternal.get(norm);
    try {
      const relInsideCwd = norm.startsWith(this.cwd.replace(/\\/g, "/").replace(/\/+$/, "") + "/")
        ? norm.slice(this.cwd.replace(/\\/g, "/").replace(/\/+$/, "").length + 1)
        : null;
      const res = await client().request("workspace.readFile", {
        cwd: this.cwd,
        path: relInsideCwd ?? norm,
        workspaceOnly: relInsideCwd !== null,
      });
      if (res.content.kind !== "text" || res.content.truncated || res.content.text.length > 1_200_000) return undefined;
      const text = res.content.text;
      this.knownExternal.set(norm, text);
      this.externalOrder.push(norm);
      if (this.externalOrder.length > MAX_EXTERNAL_FILES) {
        const drop = this.externalOrder.splice(0, 80);
        for (const key of drop) this.knownExternal.delete(key);
      }
      return text;
    } catch {
      return undefined;
    }
  }

  private pushToWorker(fileName: string, text: string) {
    this.worker.postMessage({ method: "syncFile", payload: { fileName, text } });
  }

  async warmImports(fileName: string, text: string): Promise<void> {
    void fileName;
    await this.loadTsconfigOnce();
    if (this.warmInflight) await this.warmInflight.catch(() => undefined);

    const specs = new Set(extractImportSpecifiers(text));
    for (const spec of extractReferencePaths(text)) {
      specs.add(spec.startsWith(".") ? spec : `pkg:${spec}`);
    }

    const queue: { spec: string; fromDir: string }[] = [];
    const enqueueSpec = (spec: string, fromDir: string) => {
      if (!spec || spec.startsWith("node:")) return;
      const key = `${fromDir}\0${spec}`;
      if (this.warmedSpecs.has(key)) return;
      if (this.warmedSpecs.size > 2000) return;
      this.warmedSpecs.add(key);
      queue.push({ spec, fromDir });
    };

    const fromDir = dirnameOf(fileName);
    for (const spec of specs) {
      enqueueSpec(spec.replace(/^pkg:/, ""), fromDir);
    }

    const run = (async () => {
      let processed = 0;
      while (queue.length > 0 && processed < MAX_WARM_FILES_PER_PASS) {
        const batch = queue.splice(0, 6);
        processed += batch.length;
        const results = await Promise.all(
          batch.map((item) => this.resolveAndCollect(item.spec, item.fromDir, enqueueSpec)),
        );
        for (const filesFound of results) {
          for (const [fn, content] of filesFound) {
            this.pushToWorker(fn, content);
          }
        }
      }
    })();
    this.warmInflight = run.finally(() => {
      this.warmInflight = null;
    });
    return this.warmInflight;
  }

  private async resolveAndCollect(
    spec: string,
    fromDir: string,
    enqueue: (spec: string, fromDir: string) => void,
  ): Promise<[string, string][]> {
    const found: [string, string][] = [];

    const tryCandidates = async (basePath: string, ownerDir: string) => {
      const candidates = candidateModulePaths(basePath);
      const chunkSize = 5;
      for (let i = 0; i < candidates.length; i += chunkSize) {
        const chunk = candidates.slice(i, i + chunkSize);
        const texts = await Promise.all(chunk.map((p) => this.readVirtualFile(p)));
        for (let k = 0; k < texts.length; k++) {
          const content = texts[k];
          if (content !== undefined) {
            const filePath = chunk[k]!;
            found.push([filePath, content]);
            for (const sub of extractImportSpecifiers(content)) {
              if (sub.startsWith(".") || sub.startsWith("/")) {
                enqueue(sub, dirnameOf(filePath));
              } else if (sub && !sub.startsWith("node:")) {
                enqueue(sub, ownerDir);
              }
            }
            for (const ref of extractReferencePaths(content)) {
              enqueue(ref.startsWith(".") ? ref : `@types/${ref}`, ownerDir);
            }
            return true;
          }
        }
      }
      return false;
    };

    if (spec.startsWith(".") || spec.startsWith("/")) {
      const basePath = spec.startsWith("/") ? normalizeVirtualPath(spec) : joinPath(fromDir, spec);
      await tryCandidates(basePath, fromDir);
      return found;
    }

    const aliasTarget = resolveTsconfigAlias(spec, fromDir, this.tsconfigBaseUrl, this.tsconfigPaths);
    if (aliasTarget && (await tryCandidates(aliasTarget, fromDir))) {
      return found;
    }

    const parts = spec.split("/");
    const pkgName = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
    const subPath = spec.startsWith("@") ? parts.slice(2).join("/") : parts.slice(1).join("/");

    const candidateDirs: string[] = [];
    let cur = fromDir;
    for (let depth = 0; depth < 4; depth++) {
      candidateDirs.push(joinPath(cur, "node_modules"));
      const parent = dirnameOf(cur);
      if (parent === cur) break;
      cur = parent;
    }

    for (const nmDir of candidateDirs) {
      const pkgRoot = joinPath(nmDir, pkgName);
      if (subPath) {
        const hit = await tryCandidates(joinPath(pkgRoot, subPath), fromDir);
        if (hit) return found;
      }
      const pkgJsonText = await this.readVirtualFile(joinPath(pkgRoot, "package.json"));
      if (pkgJsonText) {
        this.pushToWorker(joinPath(pkgRoot, "package.json"), pkgJsonText);
        try {
          const pkgJson = JSON.parse(pkgJsonText) as PackageJsonShape;
          const typesRel = typesEntryFromPackageJson(pkgJson);
          const typesPath = joinPath(pkgRoot, typesRel);
          if (await tryCandidates(typesPath, fromDir)) return found;
        } catch {
          // ignore malformed package.json and try default index.d.ts
        }
      }
      if (await tryCandidates(joinPath(pkgRoot, "index.d.ts"), fromDir)) return found;

      if (subPath && !subPath.startsWith(".")) {
        // Continue to next node_modules level if nothing matched at this one.
      }
    }

    if (!pkgName.startsWith("@types/")) {
      const atTypes = `@types/${pkgName}`;
      return this.resolveAndCollect(atTypes, fromDir, enqueue);
    }
    return found;
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("TS engine disposed"));
    }
    this.pending.clear();
    this.worker.terminate();
  }
}

export { isCodeFile };
