import * as tsNs from "typescript5";
import type * as TS from "typescript5";
import { isCodeFile, joinPath, normalizeVirtualPath } from "./tsPath";

const ts: typeof import("typescript5") =
  (tsNs as unknown as { default?: typeof tsNs }).default ?? tsNs;

const rawLibs = import.meta.glob("tslib5/lib.*.d.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const LIB_PREFIX = "/__tslib__/";
const libs = new Map<string, string>();
for (const [key, content] of Object.entries(rawLibs)) {
  const base = key.slice(key.lastIndexOf("/") + 1);
  libs.set(`${LIB_PREFIX}${base}`, content);
}

interface FileEntry {
  text: string;
  version: number;
}

const files = new Map<string, FileEntry>();
let projectRoot = "/";

function norm(p: string): string {
  return normalizeVirtualPath(p);
}

function getFileText(p: string): string | undefined {
  const key = norm(p);
  const lib = libs.get(key);
  if (lib !== undefined) return lib;
  return files.get(key)?.text;
}

function hasFile(p: string): boolean {
  const key = norm(p);
  if (libs.has(key)) return true;
  if (files.has(key)) return true;
  // Package.json and directory-index probes benefit from exact path checks only; TS retries extensions.
  return false;
}

function dirExists(dirInput: string): boolean {
  const dir = norm(dirInput);
  if (dir === "/" || dir === LIB_PREFIX.slice(0, -1)) return true;
  if (LIB_PREFIX.startsWith(`${dir}/`)) return true;
  const prefix = dir.endsWith("/") ? dir : `${dir}/`;
  for (const key of files.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function getDirs(dirInput: string): string[] {
  const dir = norm(dirInput);
  const prefix = dir.endsWith("/") ? dir : `${dir}/`;
  const out = new Set<string>();
  for (const key of files.keys()) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash > 0) out.add(`${prefix}${rest.slice(0, slash)}`);
  }
  return [...out];
}

function readDir(rootInput: string, extensions?: readonly string[]): string[] {
  const root = norm(rootInput);
  const prefix = root.endsWith("/") ? root : `${root}/`;
  const out: string[] = [];
  for (const key of files.keys()) {
    if (!key.startsWith(prefix)) continue;
    if (extensions && extensions.length > 0) {
      const lower = key.toLowerCase();
      if (!extensions.some((ext) => lower.endsWith(ext.toLowerCase()))) continue;
    }
    out.push(key);
  }
  return out;
}

function snapshotWithChanges(key: string) {
  const entry = files.get(key);
  if (!entry) return undefined;
  return ts.ScriptSnapshot.fromString(entry.text);
}

function scriptKindFor(fileName: string): TS.ScriptKind {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return ts.ScriptKind.JS;
  if (lower.endsWith(".json")) return ts.ScriptKind.JSON;
  return ts.ScriptKind.TS;
}

const formatOptions: TS.FormatCodeSettings = {
  indentSize: 2,
  tabSize: 2,
  convertTabsToSpaces: true,
  newLineCharacter: "\n",
  insertSpaceAfterCommaDelimiter: true,
  insertSpaceAfterSemicolonInForStatements: true,
  insertSpaceBeforeAndAfterBinaryOperators: true,
  insertSpaceAfterOpeningAndBeforeClosingNonemptyParenthesis: false,
  insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces: true,
  insertSpaceAfterOpeningAndBeforeClosingTemplateStringBraces: false,
  placeOpenBraceOnNewLineForFunctions: false,
  placeOpenBraceOnNewLineForControlBlocks: false,
};

const preferences: TS.UserPreferences = {
  includeCompletionsForModuleExports: true,
  includeCompletionsForImportStatements: true,
  includeCompletionsWithInsertText: true,
  includeCompletionsWithClassMemberSnippets: true,
  includeCompletionsWithSnippetText: true,
  includeAutomaticOptionalChainCompletions: true,
  importModuleSpecifierPreference: "relative",
  quotePreference: "single",
};

const compilerOptions: TS.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  jsx: ts.JsxEmit.ReactJSX,
  allowJs: true,
  checkJs: false,
  strict: true,
  esModuleInterop: true,
  allowSyntheticDefaultImports: true,
  skipLibCheck: true,
  resolveJsonModule: true,
  allowNonTsExtensions: true,
  allowImportingTsExtensions: true,
  experimentalDecorators: true,
  noEmit: true,
};

const host: TS.LanguageServiceHost = {
  getCompilationSettings: () => compilerOptions,
  getScriptFileNames: () => {
    const out: string[] = [];
    for (const [name] of files) {
      if (isCodeFile(name)) out.push(name);
    }
    return out;
  },
  getScriptKind: (fileName: string) => scriptKindFor(fileName),
  getScriptVersion: (fileName: string) => String(files.get(norm(fileName))?.version ?? 0),
  getScriptSnapshot: (fileName) => {
    const key = norm(fileName);
    const libText = libs.get(key);
    if (libText !== undefined) return ts.ScriptSnapshot.fromString(libText);
    return snapshotWithChanges(key);
  },
  getDefaultLibFileName: (opts) => `${LIB_PREFIX}${ts.getDefaultLibFileName(opts)}`,
  fileExists: (fileName: string) => hasFile(fileName),
  readFile: (fileName: string) => getFileText(fileName),
  readDirectory: (rootDirName, extensions) => readDir(rootDirName, extensions),
  directoryExists: (directoryName: string) => dirExists(directoryName),
  getDirectories: (directoryName: string) => getDirs(directoryName),
  realpath: (path: string) => norm(path),
  getCurrentDirectory: () => projectRoot,
  getNewLine: () => "\n",
  useCaseSensitiveFileNames: () => true,
};

const languageService = ts.createLanguageService(host, ts.createDocumentRegistry(true));

function partsText(parts?: readonly { text: string }[]): string {
  return parts ? parts.map((p) => p.text).join("") : "";
}

function flattenDiagnostic(msg: string | TS.DiagnosticMessageChain): string {
  return ts.flattenDiagnosticMessageText(msg, "\n");
}

function mapCodeChanges(changes: readonly TS.FileTextChanges[]) {
  return changes.map((fc) => ({
    fileName: norm(fc.fileName),
    isNewFile: !!fc.isNewFile,
    textChanges: fc.textChanges.map((tc) => ({
      start: tc.span.start,
      length: tc.span.length,
      newText: tc.newText,
    })),
  }));
}

function handleMethod(method: string, payload: Record<string, unknown>): unknown {
  const fileName = payload.fileName ? norm(String(payload.fileName)) : "";
  switch (method) {
    case "setProjectRoot": {
      projectRoot = norm(String(payload.root ?? "/"));
      return null;
    }
    case "syncFile": {
      const text = String(payload.text ?? "");
      const prev = files.get(fileName);
      files.set(fileName, { text, version: (prev?.version ?? 0) + 1 });
      return null;
    }
    case "removeFile": {
      files.delete(fileName);
      return null;
    }
    case "setCompilerOptions": {
      if (payload.baseUrl) compilerOptions.baseUrl = String(payload.baseUrl);
      if (payload.paths && typeof payload.paths === "object") {
        compilerOptions.paths = payload.paths as TS.MapLike<string[]>;
      }
      return null;
    }
    case "completions": {
      const position = Number(payload.position ?? 0);
      const triggerChar = String(payload.triggerCharacter ?? "");
      const validTriggerChars = [".", '"', "'", "`", "/", "@", "<", "#", " "];
      const info = languageService.getCompletionsAtPosition(fileName, position, {
        ...preferences,
        triggerKind:
          triggerChar && validTriggerChars.includes(triggerChar)
            ? ts.CompletionTriggerKind.TriggerCharacter
            : ts.CompletionTriggerKind.Invoked,
        ...(triggerChar && validTriggerChars.includes(triggerChar)
          ? { triggerCharacter: triggerChar as TS.CompletionsTriggerCharacter }
          : {}),
      });
      if (!info) return null;
      const entries = info.entries.slice(0, 500).map((entry) => {
        let data: unknown;
        try {
          data = entry.data !== undefined ? JSON.parse(JSON.stringify(entry.data)) : undefined;
        } catch {
          data = undefined;
        }
        return {
          name: entry.name,
          kind: String(entry.kind),
          kindModifiers: entry.kindModifiers ?? "",
          sortText: entry.sortText,
          insertText: entry.insertText,
          filterText: entry.filterText,
          isSnippet: entry.isSnippet,
          replacementSpan: entry.replacementSpan
            ? { start: entry.replacementSpan.start, length: entry.replacementSpan.length }
            : undefined,
          source: entry.source ? String(entry.source) : undefined,
          hasAction: entry.hasAction,
          data,
        };
      });
      return { isIncomplete: !!info.isIncomplete, entries };
    }
    case "completionDetails": {
      const details = languageService.getCompletionEntryDetails(
        fileName,
        Number(payload.position ?? 0),
        String(payload.entryName ?? ""),
        formatOptions,
        payload.source ? String(payload.source) : undefined,
        preferences,
        (payload.data ?? undefined) as TS.CompletionEntryData | undefined,
      );
      if (!details) return null;
      const docParts: string[] = [];
      const doc = partsText(details.documentation);
      if (doc) docParts.push(doc);
      const tags = details.tags
        ?.map((t) => `@${t.name}${t.text ? ` ${partsText(t.text)}` : ""}`)
        .filter(Boolean);
      if (tags?.length) docParts.push(tags.join("\n"));
      const codeActions = (details.codeActions ?? []).map((action) => ({
        description: action.description,
        changes: mapCodeChanges(action.changes as readonly TS.FileTextChanges[]),
      }));
      return {
        detail: partsText(details.displayParts),
        doc: docParts.join("\n\n"),
        codeActions,
      };
    }
    case "hover": {
      const info = languageService.getQuickInfoAtPosition(fileName, Number(payload.position ?? 0));
      if (!info) return null;
      return {
        display: partsText(info.displayParts),
        doc: partsText(info.documentation),
        start: info.textSpan.start,
        length: info.textSpan.length,
      };
    }
    case "signatureHelp": {
      const help = languageService.getSignatureHelpItems(fileName, Number(payload.position ?? 0), {
        triggerReason: { kind: "invoked" },
      });
      if (!help) return null;
      return {
        selectedItemIndex: help.selectedItemIndex,
        argumentIndex: help.argumentIndex,
        items: help.items.map((item) => {
          const paramLabels = item.parameters.map((p) => {
            const raw = p as unknown as { displayParts?: { text: string }[]; name?: string };
            return partsText(raw.displayParts) || raw.name || "";
          });
          const label =
            partsText(item.prefixDisplayParts) +
            paramLabels.join(partsText(item.separatorDisplayParts)) +
            partsText(item.suffixDisplayParts);
          return { label, params: paramLabels, doc: partsText(item.documentation) };
        }),
      };
    }
    case "diagnostics": {
      const fileNames = (payload.fileNames as string[] | undefined) ?? [];
      const result: Record<string, { start: number; length: number; message: string; severity: number; code: number }[]> = {};
      for (const rawName of fileNames) {
        const fn = norm(rawName);
        if (!files.has(fn)) continue;
        let diags: readonly TS.Diagnostic[] = [];
        try {
          diags = [...languageService.getSyntacticDiagnostics(fn), ...languageService.getSemanticDiagnostics(fn)];
        } catch {
          continue;
        }
        result[fn] = diags
          .filter((d) => d.start !== undefined)
          .map((d) => ({
            start: d.start!,
            length: d.length ?? 0,
            message: flattenDiagnostic(d.messageText),
            severity: d.category === ts.DiagnosticCategory.Error ? 1 : d.category === ts.DiagnosticCategory.Warning ? 2 : 3,
            code: d.code,
          }));
      }
      return result;
    }
    case "definition": {
      const res = languageService.getDefinitionAndBoundSpan(fileName, Number(payload.position ?? 0));
      return (res?.definitions ?? []).map((d) => ({
        fileName: norm(d.fileName),
        start: d.textSpan.start,
        length: d.textSpan.length,
      }));
    }
    case "references": {
      const res = languageService.getReferencesAtPosition(fileName, Number(payload.position ?? 0)) ?? [];
      return res.map((r) => ({ fileName: norm(r.fileName), start: r.textSpan.start, length: r.textSpan.length }));
    }
    case "renameLocations": {
      const info = languageService.getRenameInfo(fileName, Number(payload.position ?? 0), preferences);
      if (!info.canRename) return { error: "errorMessage" in info ? String(info.errorMessage) : "Cannot rename symbol" };
      const locs = languageService.findRenameLocations(fileName, Number(payload.position ?? 0), false, false, preferences) ?? [];
      return {
        locations: locs.map((l) => ({
          fileName: norm(l.fileName),
          start: l.textSpan.start,
          length: l.textSpan.length,
          prefixText: l.prefixText,
          suffixText: l.suffixText,
        })),
      };
    }
    case "format":
      return languageService
        .getFormattingEditsForDocument(fileName, formatOptions)
        .map((tc) => ({ start: tc.span.start, length: tc.span.length, newText: tc.newText }));
    case "codeActions": {
      const start = Number(payload.start ?? 0);
      const end = Number(payload.end ?? start);
      const codes = (payload.errorCodes as number[] | undefined) ?? [];
      const out: { title: string; kind?: string; changes: unknown[] }[] = [];
      if (codes.length) {
        const fixes = languageService.getCodeFixesAtPosition(fileName, start, end, codes, formatOptions, preferences);
        for (const fix of fixes) {
          out.push({ title: fix.description, kind: "quickfix", changes: mapCodeChanges(fix.changes as readonly TS.FileTextChanges[]) });
        }
      }
      if (payload.includeOrganize) {
        try {
          const org = languageService.organizeImports(
            { type: "All", mode: "All", fileName } as unknown as TS.OrganizeImportsArgs,
            formatOptions,
            preferences,
          );
          if (org.length) {
            out.push({
              title: "Organize Imports",
              kind: "source.organizeImports",
              changes: mapCodeChanges(org as readonly TS.FileTextChanges[]),
            });
          }
        } catch {
          // ignore organize import failures on incomplete files
        }
      }
      return out;
    }
    case "inlayHints": {
      const start = Number(payload.start ?? 0);
      const end = Number(payload.end ?? start);
      const hints = languageService.provideInlayHints(fileName, { start, length: Math.max(0, end - start) }, preferences) ?? [];
      return hints.map((h) => ({
        position: h.position,
        text: h.text || (h.displayParts ? h.displayParts.map((p) => p.text).join("") : ""),
        kind: h.kind === ts.InlayHintKind.Parameter ? 2 : 1,
        padLeft: !!h.whitespaceBefore,
        padRight: !!h.whitespaceAfter,
      }));
    }
    case "openFolderHint": {
      return joinPath("/", String(payload.name ?? ""));
    }
    default:
      throw new Error(`Unknown TS worker method: ${method}`);
  }
}

const workerGlobal = globalThis as unknown as {
  onmessage: ((ev: MessageEvent) => void) | null;
  postMessage: (data: unknown) => void;
};

workerGlobal.onmessage = (ev: MessageEvent) => {
  const data = ev.data as { id?: number; method: string; payload?: Record<string, unknown> };
  if (!data || typeof data.method !== "string") return;
  try {
    const result = handleMethod(data.method, data.payload ?? {});
    if (data.id !== undefined) {
      workerGlobal.postMessage({ id: data.id, result });
    }
  } catch (err) {
    if (data.id !== undefined) {
      workerGlobal.postMessage({ id: data.id, error: err instanceof Error ? err.message : String(err) });
    }
  }
};
