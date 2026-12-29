import type * as Monaco from "monaco-editor";
import { AlertTriangleIcon, Code2Icon, PanelRightIcon, RefreshCwIcon, SaveIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { client } from "~/api/client";
import { useT } from "~/i18n";
import { basename } from "~/lib/format";
import { DEFAULT_MONO_FONT_STACK } from "~/lib/fonts";
import { cn } from "~/lib/utils";
import { preferredMode, usePrefs } from "~/state/prefs";
import { actions, setEditorTabDirty, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { RightDrawer } from "./RightDrawer";
import { MobileSidebarButton } from "./Shell";
import { ThreadTabs } from "./ThreadTabs";
import { Button } from "./ui/button";
import { Tip } from "./ui/overlay";
import { Spinner } from "./ui/primitives";
import { useHeaderChromeClass, useWindowDragProps } from "./WindowChrome";
import { lspLanguageForMonaco, monacoLanguageForPath, pathToFileUri } from "./editor/languages";
import { EditorLspBridge, type LspStatus } from "./editor/lspClient";
import { ensureMonaco, LUNEE_DARK_THEME, LUNEE_LIGHT_THEME } from "./editor/monacoSetup";

interface OpenDoc {
  path: string;
  language: string;
  savedText: string;
  draft: string;
  modifiedMs: number | null;
  loading: boolean;
  error: string | null;
  conflict: boolean;
  dirty: boolean;
}

const LSP_STATUS_KEY: Record<LspStatus, "editor.lsp.idle" | "editor.lsp.starting" | "editor.lsp.ready" | "editor.lsp.unavailable" | "editor.lsp.error"> = {
  idle: "editor.lsp.idle",
  starting: "editor.lsp.starting",
  ready: "editor.lsp.ready",
  unavailable: "editor.lsp.unavailable",
  error: "editor.lsp.error",
};

export function EditorTabView({
  tabRoot,
  editorId,
  cwd,
}: {
  tabRoot: string;
  editorId: string;
  cwd: string;
}) {
  const t = useT();
  const drag = useWindowDragProps();
  const chromeClass = useHeaderChromeClass("main");
  const projects = useStore((s) => s.projects);
  const tab = useStore((s) => s.editorTabs[tabRoot]?.find((entry) => entry.id === editorId));
  const theme = usePrefs((s) => s.theme);
  const systemDark = usePrefs((s) => s.systemDark);
  const isDark = preferredMode(theme, systemDark) === "dark";
  const rootPath = cwd || projects[0]?.path || null;

  const hostRef = useRef<HTMLDivElement>(null);
  const monacoRef = useRef<typeof Monaco | null>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const lspRef = useRef<EditorLspBridge | null>(null);
  const modelsRef = useRef<Map<string, Monaco.editor.ITextModel>>(new Map());
  const docsRef = useRef<Map<string, OpenDoc>>(new Map());
  const activePathRef = useRef<string | null>(null);
  const openPathsRef = useRef<string[]>([]);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef<Map<string, number>>(new Map());
  const suppressChangeRef = useRef(false);
  const saveRef = useRef<(force?: boolean) => void>(() => undefined);

  const [openPaths, setOpenPaths] = useState<string[]>(() => tab?.files ?? []);
  const [activePath, setActivePath] = useState<string | null>(() => tab?.activeFile ?? null);
  const [docsSnapshot, setDocsSnapshot] = useState<Record<string, OpenDoc>>({});
  const [saving, setSaving] = useState(false);
  const [editorReady, setEditorReady] = useState(false);
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  const [lspStates, setLspStates] = useState<Record<string, { status: LspStatus; detail?: string }>>({});

  activePathRef.current = activePath;
  openPathsRef.current = openPaths;

  const syncSnapshot = (path: string, doc: OpenDoc) => {
    docsRef.current.set(path, doc);
    setDocsSnapshot((prev) => ({ ...prev, [path]: doc }));
  };

  useEffect(() => {
    if (!tab) return;
    setOpenPaths((prev) => {
      const merged = [...prev];
      for (const f of tab.files) {
        if (!merged.includes(f)) merged.push(f);
      }
      return merged.length === prev.length ? prev : merged;
    });
    if (tab.activeFile && tab.activeFile !== activePathRef.current) {
      setActivePath(tab.activeFile);
    }
  }, [tab?.files, tab?.activeFile, tab?.jumpSeq]);

  // Ensure the right drawer opens to Files when entering the editor workspace.
  useEffect(() => {
    const cur = useStore.getState().rightDrawer;
    if (!cur) actions.openFilesDrawer();
  }, [editorId]);

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;
    const monaco = ensureMonaco();
    monacoRef.current = monaco;

    const editor = monaco.editor.create(container, {
      automaticLayout: true,
      theme: isDark ? LUNEE_DARK_THEME : LUNEE_LIGHT_THEME,
      fontSize: 13.5,
      fontFamily: DEFAULT_MONO_FONT_STACK,
      minimap: { enabled: true },
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      tabSize: 2,
      renderWhitespace: "selection",
      bracketPairColorization: { enabled: true },
      "semanticHighlighting.enabled": true,
      hover: { enabled: "on" },
      quickSuggestions: true,
      parameterHints: { enabled: true },
      suggestOnTriggerCharacters: true,
      gotoLocation: { multipleDefinitions: "peek", multipleReferences: "peek" },
      stickyScroll: { enabled: true },
      linkedEditing: true,
      colorDecorators: true,
      wordWrap: "off",
    });
    editorRef.current = editor;
    setEditorReady(true);

    const bridge = new EditorLspBridge(monaco, cwd, (relPath, line, col) => {
      actions.openFileInEditorTab(tabRoot, editorId, cwd, relPath, line, col);
    });
    lspRef.current = bridge;
    const unsubStatus = bridge.onStatus((language, status, detail) => {
      setLspStates((prev) => ({ ...prev, [language]: { status, detail } }));
    });

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      saveRef.current(false);
    });

    const cursorDisp = editor.onDidChangeCursorPosition((event) => {
      setCursor({ line: event.position.lineNumber, col: event.position.column });
    });

    const models = modelsRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cursorDisp.dispose();
      unsubStatus();
      bridge.dispose();
      lspRef.current = null;
      for (const model of models.values()) model.dispose();
      models.clear();
      editor.dispose();
      editorRef.current = null;
      monacoRef.current = null;
      setEditorReady(false);
    };
  }, [cwd, editorId, tabRoot]);

  useEffect(() => {
    monacoRef.current?.editor.setTheme(isDark ? LUNEE_DARK_THEME : LUNEE_LIGHT_THEME);
  }, [isDark]);

  const loadDoc = async (relPath: string, forceReload = false) => {
    const existing = docsRef.current.get(relPath);
    if (existing && !forceReload && !existing.error) {
      return;
    }
    const language = monacoLanguageForPath(relPath);
    const placeholder: OpenDoc = {
      path: relPath,
      language,
      savedText: "",
      draft: "",
      modifiedMs: null,
      loading: true,
      error: null,
      conflict: false,
      dirty: false,
    };
    syncSnapshot(relPath, placeholder);

    const seq = (loadSeqRef.current.get(relPath) ?? 0) + 1;
    loadSeqRef.current.set(relPath, seq);
    const isStale = () =>
      !mountedRef.current ||
      loadSeqRef.current.get(relPath) !== seq ||
      (activePathRef.current !== relPath && !openPathsRef.current.includes(relPath));

    try {
      const result = await client().request("workspace.readFile", { cwd, path: relPath });
      if (isStale()) return;
      if (result.content.kind !== "text") {
        syncSnapshot(relPath, { ...placeholder, loading: false, error: t("editor.nonText") });
        return;
      }
      const text = result.content.text;
      const doc: OpenDoc = {
        path: relPath,
        language,
        savedText: text,
        draft: text,
        modifiedMs: result.modifiedMs ?? null,
        loading: false,
        error: result.content.truncated ? t("editor.truncated") : null,
        conflict: false,
        dirty: false,
      };
      syncSnapshot(relPath, doc);

      const monaco = monacoRef.current;
      if (!monaco) return;
      const uri = monaco.Uri.parse(pathToFileUri(cwd, relPath));
      let model = modelsRef.current.get(relPath);
      if (!model || model.isDisposed()) {
        const existingGlobal = monaco.editor.getModel(uri);
        if (existingGlobal) {
          model = existingGlobal;
          monaco.editor.setModelLanguage(model, language);
          suppressChangeRef.current = true;
          model.setValue(text);
          suppressChangeRef.current = false;
        } else {
          model = monaco.editor.createModel(text, language, uri);
        }
        modelsRef.current.set(relPath, model);
        model.onDidChangeContent(() => {
          if (suppressChangeRef.current) return;
          const cur = docsRef.current.get(relPath);
          if (!cur) return;
          const value = model!.getValue();
          syncSnapshot(relPath, { ...cur, draft: value, dirty: value !== cur.savedText });
          const lspLang = lspLanguageForMonaco(cur.language);
          if (lspLang) lspRef.current?.didChange(lspLang, relPath, value);
        });
      } else {
        monaco.editor.setModelLanguage(model, language);
        suppressChangeRef.current = true;
        model.setValue(text);
        suppressChangeRef.current = false;
      }
      if (activePathRef.current === relPath && editorRef.current) {
        editorRef.current.setModel(model);
      }
      const lspLang = lspLanguageForMonaco(language);
      if (lspLang) void lspRef.current?.didOpen(lspLang, relPath, text);
    } catch (err) {
      if (isStale()) return;
      syncSnapshot(relPath, { ...placeholder, loading: false, error: errorMessage(err) });
    }
  };

  useEffect(() => {
    if (!editorReady) return;
    if (!activePath) {
      editorRef.current?.setModel(null);
      return;
    }
    const existingModel = modelsRef.current.get(activePath);
    if (existingModel && !existingModel.isDisposed()) {
      editorRef.current?.setModel(existingModel);
      if (tab?.jumpLine && tab.activeFile === activePath) {
        const line = tab.jumpLine;
        const col = tab.jumpCol ?? 1;
        editorRef.current?.setPosition({ lineNumber: line, column: col });
        editorRef.current?.revealPositionInCenter({ lineNumber: line, column: col });
        editorRef.current?.focus();
      }
      return;
    }
    void loadDoc(activePath).then(() => {
      if (activePathRef.current === activePath && tab?.jumpLine && tab.activeFile === activePath) {
        const line = tab.jumpLine;
        const col = tab.jumpCol ?? 1;
        editorRef.current?.setPosition({ lineNumber: line, column: col });
        editorRef.current?.revealPositionInCenter({ lineNumber: line, column: col });
        editorRef.current?.focus();
      }
    });
  }, [editorReady, activePath, tab?.jumpSeq]);

  const saveActive = async (force = false) => {
    const path = activePathRef.current;
    if (!path || saving) return;
    const doc = docsRef.current.get(path);
    if (!doc || doc.loading || doc.error) return;
    const savedContent = doc.draft;
    setSaving(true);
    try {
      const res = await client().request("workspace.writeFile", {
        cwd,
        path,
        content: savedContent,
        expectedModifiedMs: force ? null : doc.modifiedMs,
      });
      const latest = docsRef.current.get(path);
      if (res.conflict) {
        if (latest) syncSnapshot(path, { ...latest, conflict: true });
        toast.error(t("editor.conflictToast"));
        return;
      }
      if (latest) {
        syncSnapshot(path, {
          ...latest,
          savedText: savedContent,
          modifiedMs: res.modifiedMs ?? null,
          dirty: latest.draft !== savedContent,
          conflict: false,
        });
      }
      const lspLang = lspLanguageForMonaco(doc.language);
      if (lspLang) lspRef.current?.didSave(lspLang, path, savedContent);
      void actions.refreshGitStatus(cwd);
      toast.success(t("editor.saved"));
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };
  saveRef.current = (force) => void saveActive(force);

  const selectFile = (path: string) => {
    setActivePath(path);
    actions.openFileInEditorTab(tabRoot, editorId, cwd, path);
  };

  const closeFile = (path: string) => {
    const doc = docsRef.current.get(path);
    if (doc?.dirty && !window.confirm(t("editor.confirmCloseFile", { name: basename(path) }))) {
      return;
    }
    loadSeqRef.current.set(path, (loadSeqRef.current.get(path) ?? 0) + 1);
    const lspLang = doc ? lspLanguageForMonaco(doc.language) : null;
    if (lspLang) lspRef.current?.didClose(lspLang, path);
    const model = modelsRef.current.get(path);
    if (model && !model.isDisposed()) model.dispose();
    modelsRef.current.delete(path);
    docsRef.current.delete(path);
    setDocsSnapshot((prev) => {
      const next = { ...prev };
      delete next[path];
      return next;
    });
    const idx = openPaths.indexOf(path);
    const remaining = openPaths.filter((p) => p !== path);
    setOpenPaths(remaining);
    if (activePath === path) {
      const next = remaining[Math.min(idx, remaining.length - 1)] ?? null;
      setActivePath(next);
    }
    actions.closeFileInEditorTab(tabRoot, editorId, path);
  };

  const activeDoc = activePath ? docsSnapshot[activePath] : undefined;
  const hasDirty = Object.values(docsSnapshot).some((d) => d.dirty);
  useEffect(() => {
    setEditorTabDirty(editorId, hasDirty);
    if (!hasDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [editorId, hasDirty]);
  useEffect(() => () => setEditorTabDirty(editorId, false), [editorId]);
  const activeLspLang = activeDoc ? lspLanguageForMonaco(activeDoc.language) : null;
  const activeLsp = activeLspLang ? lspStates[activeLspLang] : undefined;

  const hasDrawer = useStore((s) => !!s.rightDrawer);
  return (
    <div className={cn("flex min-h-0 flex-1", hasDrawer && "md:gap-2")}>
      <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", hasDrawer && "lunee-split-pane")}>
        <header {...drag} className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 border-b px-(--workspace-gutter)", chromeClass)}>
          <MobileSidebarButton />
          <ThreadTabs activeId={null} tabRoot={tabRoot} activeEditorId={editorId} projectPath={rootPath} />
          <div aria-hidden className="min-w-0 flex-1 self-stretch" />
          <Tip label={t("editor.rightPanelTip")}>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("editor.rightPanel")}
              onClick={() => {
                const cur = useStore.getState().rightDrawer;
                if (cur && ["changes", "files", "terminal", "preview", "side"].includes(cur.kind)) actions.closeDrawer();
                else actions.reopenWorkspaceDrawer();
              }}
            >
              <PanelRightIcon />
            </Button>
          </Tip>
        </header>

        <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b bg-muted/20 px-2">
          <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto no-scrollbar">
            {openPaths.map((p) => {
              const doc = docsSnapshot[p];
              const isActive = p === activePath;
              return (
                <div
                  key={p}
                  className={cn(
                    "group/ftab relative flex h-6 max-w-48 shrink-0 items-center rounded px-2 text-xs transition-colors",
                    isActive ? "bg-background font-medium text-foreground shadow-xs" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )}
                >
                  <button
                    type="button"
                    title={p}
                    onClick={() => selectFile(p)}
                    className="flex min-w-0 cursor-pointer items-center gap-1.5 pe-4"
                  >
                    <span className="truncate">{basename(p) || p}</span>
                    {doc?.dirty ? <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-label={t("editor.unsaved")} /> : null}
                  </button>
                  <button
                    type="button"
                    aria-label={t("editor.closeFile")}
                    onClick={() => closeFile(p)}
                    className="absolute inset-y-0 end-0.5 my-auto inline-flex size-4 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-60 hover:bg-foreground/10 hover:text-foreground hover:opacity-100"
                  >
                    <XIcon className="size-3" />
                  </button>
                </div>
              );
            })}
          </div>
          {activeDoc ? (
            <div className="flex shrink-0 items-center gap-1">
              <Tip label={t("editor.reload")}>
                <Button size="icon-xs" variant="ghost" onClick={() => void loadDoc(activeDoc.path, true)}>
                  <RefreshCwIcon className="size-3.5" />
                </Button>
              </Tip>
              <Button
                size="xs"
                variant={activeDoc.dirty ? "default" : "ghost-muted"}
                disabled={saving || Boolean(activeDoc.error) || !activeDoc.dirty}
                onClick={() => void saveActive(false)}
              >
                {saving ? <Spinner className="size-3" /> : <SaveIcon className="size-3.5" />}
                {t("editor.save")}
              </Button>
            </div>
          ) : null}
        </div>

        {activeDoc?.conflict ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-warning/10 px-3 py-1.5 text-xs text-warning-foreground">
            <span className="flex items-center gap-1.5">
              <AlertTriangleIcon className="size-3.5 shrink-0" />
              {t("editor.conflictBanner")}
            </span>
            <div className="flex items-center gap-1.5">
              <Button size="xs" variant="outline" onClick={() => void loadDoc(activeDoc.path, true)}>
                {t("editor.reload")}
              </Button>
              <Button size="xs" variant="default" onClick={() => void saveActive(true)}>
                {t("editor.overwrite")}
              </Button>
            </div>
          </div>
        ) : null}

        <div className="relative min-h-0 flex-1 bg-background">
          <div ref={hostRef} className={cn("h-full w-full", (!activePath || activeDoc?.loading || activeDoc?.error) && "invisible")} />
          {!activePath ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
              <Code2Icon className="size-8 opacity-40" />
              <p>{t("editor.emptyHint")}</p>
            </div>
          ) : activeDoc?.loading ? (
            <div className="absolute inset-0 flex items-center justify-center">
              <Spinner className="size-5 text-muted-foreground" />
            </div>
          ) : activeDoc?.error ? (
            <div className="absolute inset-0 flex items-center justify-center p-6 text-sm text-destructive-foreground">
              {activeDoc.error}
            </div>
          ) : null}
        </div>

        <footer className="flex h-6 shrink-0 items-center justify-between gap-3 border-t bg-muted/20 px-3 text-[11px] text-muted-foreground">
          <div className="flex min-w-0 items-center gap-3">
            <span className="truncate font-mono">{activePath ?? cwd}</span>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            {activeLspLang ? (
              <button
                type="button"
                title={activeLsp?.detail}
                onClick={() => void lspRef.current?.ensureSession(activeLspLang)}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1 hover:text-foreground",
                  activeLsp?.status === "ready" && "text-success-foreground",
                  activeLsp?.status === "error" && "text-destructive-foreground",
                )}
              >
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    activeLsp?.status === "ready"
                      ? "bg-emerald-500"
                      : activeLsp?.status === "starting"
                        ? "bg-warning"
                        : activeLsp?.status === "error"
                          ? "bg-destructive"
                          : "bg-muted-foreground/50",
                  )}
                />
                <span>
                  {activeLsp?.status === "ready" && activeLsp.detail
                    ? activeLsp.detail
                    : t(LSP_STATUS_KEY[activeLsp?.status ?? "idle"])}
                </span>
              </button>
            ) : null}
            {activeDoc ? (
              <>
                <span className="tabular-nums">
                  {cursor.line}:{cursor.col}
                </span>
                <span className="uppercase">{activeDoc.language}</span>
              </>
            ) : null}
          </div>
        </footer>
      </div>
      <RightDrawer threadId={tabRoot} />
    </div>
  );
}
