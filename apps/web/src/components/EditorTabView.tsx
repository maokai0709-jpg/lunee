import { AlertTriangleIcon, ChevronRightIcon, Code2Icon, GitCompareIcon, PanelRightIcon, PlugIcon, RefreshCwIcon, SaveIcon, SearchIcon, SparklesIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Compartment, EditorState, Prec, StateEffect, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { LSPPlugin } from "@codemirror/lsp-client";
import { client } from "~/api/client";
import { useT } from "~/i18n";
import { basename } from "~/lib/format";
import { cn } from "~/lib/utils";
import { preferredMode, usePrefs } from "~/state/prefs";
import { getEditorDraft, setEditorDraft, withEditorDraft } from "~/state/editorDrafts";
import { actions, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { RightDrawer } from "./RightDrawer";
import { MobileSidebarButton } from "./Shell";
import { ThreadTabs } from "./ThreadTabs";
import { Button } from "./ui/button";
import { Tip } from "./ui/overlay";
import { Spinner } from "./ui/primitives";
import { useHeaderChromeClass, useWindowDragProps } from "./WindowChrome";
import "./editor/cmEditor.css";
import { baseEditorExtensions, syntaxThemeExtension, uiThemeExtension } from "./editor/editorSetup";
import { languageLabelForPath, loadLanguageExtension, lspTargetForPath, pathToFileUri } from "./editor/languages";
import { CmLspManager, type LspStatus, type WorkspaceEditHost } from "./editor/lspClient";
import { codeCompletionExtension, backendCompletionFacet, completionKeywordsFacet, keywordsForLanguageKey, createLspCompletionSource } from "./editor/lspCompletion";
import { codeActionsExtension, inlayHintsExtension, lspCodeActionProvider, lspInlayHintProvider } from "./editor/lspWidgets";
import { applySpanChangesInFiles, type SpanTextChange } from "./editor/fileSpanChanges";
import { TsEngineClient, isTsLanguagePath, toFsPath } from "./editor/tsEngine";
import { normalizeVirtualPath } from "./editor/tsPath";
import { TsFeatureSession } from "./editor/tsFeatures";
import { LspServersMenu } from "./editor/LspServersMenu";
import { SplitDiffView } from "./drawer/ChangesPanel";
import { breadcrumbPathAtLine, fetchDocumentSymbols, fetchWorkspaceSymbols, type OutlineSymbol } from "./editor/breadcrumbs";
import { gitDiffGutterExtension, parseUnifiedDiffLines, setGitLineChanges } from "./editor/gitDiffGutter";
import { editsToChanges, type TextEdit } from "./editor/lspTextEdits";
import { QuickOpenOverlay } from "./editor/quickOpen";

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

interface ViewEntry {
  view: EditorView;
  container: HTMLDivElement;
  uri: string;
  fsPath: string;
  isTs: boolean;
  appearance: Compartment;
  wrap: Compartment;
  tsSession: TsFeatureSession | null;
}

const LSP_STATUS_KEY: Record<LspStatus, "editor.lsp.idle" | "editor.lsp.starting" | "editor.lsp.ready" | "editor.lsp.unavailable" | "editor.lsp.error"> = {
  idle: "editor.lsp.idle",
  starting: "editor.lsp.starting",
  ready: "editor.lsp.ready",
  unavailable: "editor.lsp.unavailable",
  error: "editor.lsp.error",
};

function normalizeUriKey(uri: string): string {
  try {
    return decodeURIComponent(uri).replace(/\\/g, "/").toLowerCase();
  } catch {
    return uri.replace(/\\/g, "/").toLowerCase();
  }
}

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
  const codeWrap = usePrefs((s) => s.codeWrap);
  const isDark = preferredMode(theme, systemDark) === "dark";
  const rootPath = cwd || projects[0]?.path || null;

  const hostRef = useRef<HTMLDivElement>(null);
  const viewsRef = useRef<Map<string, ViewEntry>>(new Map());
  const loadPromisesRef = useRef<Map<string, Promise<void>>>(new Map());
  const lspRef = useRef<CmLspManager | null>(null);
  const tsEngineRef = useRef<TsEngineClient | null>(null);
  const docsRef = useRef<Map<string, OpenDoc>>(new Map());
  const activePathRef = useRef<string | null>(null);
  const openPathsRef = useRef<string[]>([]);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef<Map<string, number>>(new Map());
  const isDarkRef = useRef(isDark);
  const codeWrapRef = useRef(codeWrap);
  const saveRef = useRef<(force?: boolean) => void>(() => undefined);

  const [openPaths, setOpenPaths] = useState<string[]>(() => tab?.files ?? []);
  const [activePath, setActivePath] = useState<string | null>(() => tab?.activeFile ?? null);
  const [docsSnapshot, setDocsSnapshot] = useState<Record<string, OpenDoc>>({});
  const [saving, setSaving] = useState(false);
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  const [lspMenuOpen, setLspMenuOpen] = useState(false);
  const [quickOpenVisible, setQuickOpenVisible] = useState(false);
  const [diffMode, setDiffMode] = useState(false);
  const [diffText, setDiffText] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [fileSymbols, setFileSymbols] = useState<OutlineSymbol[]>([]);
  const [lspStates, setLspStates] = useState<Record<string, { status: LspStatus; detail?: string }>>({
    "builtin-ts": { status: "ready" },
  });
  const formatRef = useRef<() => void>(() => undefined);
  const quickOpenRef = useRef<() => void>(() => undefined);
  const gitDiffRef = useRef<(relPath: string) => void>(() => undefined);

  activePathRef.current = activePath;
  openPathsRef.current = openPaths;
  isDarkRef.current = isDark;
  codeWrapRef.current = codeWrap;

  const syncSnapshot = (path: string, doc: OpenDoc) => {
    docsRef.current.set(path, doc);
    // A file that is loading or failed to load keeps the draft it had.
    if (!doc.loading && !doc.error) {
      setEditorDraft(editorId, path, doc.dirty ? { text: doc.draft, savedText: doc.savedText, modifiedMs: doc.modifiedMs } : null);
    }
    setDocsSnapshot((prev) => ({ ...prev, [path]: doc }));
  };

  const nextFrame = () =>
    new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });

  const positionForLineCol = (state: EditorState, line: number, col: number) => {
    const lineObj = state.doc.line(Math.max(1, Math.min(line, state.doc.lines)));
    return Math.min(lineObj.to, lineObj.from + Math.max(0, col - 1));
  };

  const getViewByFsPath = (fsPath: string): EditorView | null => {
    const target = normalizeVirtualPath(fsPath).toLowerCase();
    for (const entry of viewsRef.current.values()) {
      if (entry.fsPath.toLowerCase() === target) return entry.view;
    }
    return null;
  };

  const applySpanChanges = (changes: SpanTextChange[]) =>
    applySpanChangesInFiles({ cwd, changes, getViewByFsPath, userEvent: "change.lsp" });

  const updateViewVisibility = (currentActive: string | null, snap: Record<string, OpenDoc>) => {
    for (const [path, entry] of viewsRef.current) {
      const doc = snap[path];
      const visible = path === currentActive && !doc?.loading && !doc?.error;
      entry.container.style.display = visible ? "" : "none";
      if (visible) entry.view.requestMeasure();
    }
  };

  useEffect(() => {
    updateViewVisibility(activePath, docsSnapshot);
  }, [activePath, docsSnapshot]);

  useEffect(() => {
    if (!tab) return;
    setOpenPaths((prev) => {
      const merged = [...prev];
      for (const f of tab.files) {
        if (!merged.includes(f)) merged.push(f);
      }
      openPathsRef.current = merged;
      return merged.length === prev.length ? prev : merged;
    });
    if (tab.activeFile && tab.activeFile !== activePathRef.current) {
      activePathRef.current = tab.activeFile;
      setActivePath(tab.activeFile);
    }
  }, [tab?.files, tab?.activeFile, tab?.jumpSeq]);

  useEffect(() => {
    const cur = useStore.getState().rightDrawer;
    if (!cur) actions.openFilesDrawer();
  }, [editorId]);

  const destroyViewFor = (path: string) => {
    const entry = viewsRef.current.get(path);
    if (!entry) return;
    viewsRef.current.delete(path);
    entry.tsSession?.dispose();
    entry.view.destroy();
    entry.container.remove();
  };

  const getTsEngine = (): TsEngineClient => {
    if (!tsEngineRef.current) {
      tsEngineRef.current = new TsEngineClient(cwd, (changes) => applySpanChanges(changes));
    }
    return tsEngineRef.current;
  };

  const openFileAtImpl = async (relPath: string, line?: number, col?: number): Promise<EditorView | null> => {
    const key = relPath.replace(/\\/g, "/");
    activePathRef.current = key;
    openPathsRef.current = openPathsRef.current.includes(key) ? openPathsRef.current : [...openPathsRef.current, key];
    setOpenPaths(openPathsRef.current);
    setActivePath(key);
    actions.openFileInEditorTab(tabRoot, editorId, cwd, key);
    await loadDoc(key).catch(() => undefined);
    await nextFrame();
    const entry = viewsRef.current.get(key);
    if (!entry || !mountedRef.current) return null;
    if (line !== undefined) {
      const pos = positionForLineCol(entry.view.state, line, col ?? 1);
      entry.view.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: "center" }),
      });
      entry.view.focus();
    }
    return entry.view;
  };

  useEffect(() => {
    mountedRef.current = true;
    const host = hostRef.current;

    const workspaceHost: WorkspaceEditHost = {
      cwd,
      getViewByUri: (uri) => {
        const target = normalizeUriKey(uri);
        for (const entry of viewsRef.current.values()) {
          if (normalizeUriKey(entry.uri) === target || normalizeUriKey(entry.fsPath) === target.replace(/^file:\/\//, "")) {
            return entry.view;
          }
        }
        return null;
      },
      openFileAt: (relPath, line, col) => openFileAtImpl(relPath, line, col),
    };

    const manager = new CmLspManager(workspaceHost, (serverKey, status, detail) => {
      if (mountedRef.current) setLspStates((prev) => ({ ...prev, [serverKey]: { status, detail } }));
    });
    lspRef.current = manager;

    return () => {
      mountedRef.current = false;
      lspRef.current = null;
      manager.closeAll();
      void tsEngineRef.current?.dispose();
      tsEngineRef.current = null;
      for (const key of [...viewsRef.current.keys()]) destroyViewFor(key);
      if (host) host.replaceChildren();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, editorId, tabRoot]);

  useEffect(() => {
    const appearance: Extension = [uiThemeExtension(isDark), syntaxThemeExtension(isDark)];
    for (const entry of viewsRef.current.values()) {
      entry.view.dispatch({ effects: entry.appearance.reconfigure(appearance) });
    }
  }, [isDark]);

  useEffect(() => {
    for (const entry of viewsRef.current.values()) {
      entry.view.dispatch({ effects: entry.wrap.reconfigure(codeWrap ? EditorView.lineWrapping : []) });
    }
  }, [codeWrap]);

  const attachLspForEntry = async (path: string, entry: ViewEntry) => {
    const target = entry.isTs || tab?.standalone ? null : lspTargetForPath(path);
    const manager = lspRef.current;
    if (!target || !manager || LSPPlugin.get(entry.view)) return;
    const handle = await manager.ensureSession(target.serverKey);
    if (!handle || viewsRef.current.get(path) !== entry || LSPPlugin.get(entry.view)) return;
    entry.view.dispatch({
      effects: StateEffect.appendConfig.of(handle.plugin(entry.uri, target.languageId)),
    });
  };

  const loadDoc = (relPath: string, forceReload = false): Promise<void> => {
    const inflight = loadPromisesRef.current.get(relPath);
    if (inflight && !forceReload) return inflight;

    const task = (async () => {
      const existing = docsRef.current.get(relPath);
      const existingEntry = viewsRef.current.get(relPath);
      if (existing && !forceReload && !existing.error && existingEntry) return;

      const language = languageLabelForPath(relPath);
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
      updateViewVisibility(activePathRef.current, Object.fromEntries(docsRef.current));

      const seq = (loadSeqRef.current.get(relPath) ?? 0) + 1;
      loadSeqRef.current.set(relPath, seq);
      const isStale = () =>
        !mountedRef.current ||
        loadSeqRef.current.get(relPath) !== seq ||
        (activePathRef.current !== relPath && !openPathsRef.current.includes(relPath));

      try {
        const [result, grammarExt] = await Promise.all([
          client().request("workspace.readFile", { cwd, path: relPath }),
          loadLanguageExtension(relPath),
        ]);
        if (isStale()) return;
        if (result.content.kind !== "text") {
          syncSnapshot(relPath, { ...placeholder, loading: false, error: t("editor.nonText") });
          return;
        }
        const kept = result.content.truncated || (forceReload && !existing?.error) ? undefined : getEditorDraft(editorId, relPath);
        const { text, savedText, modifiedMs, conflict } = withEditorDraft(kept, result.content.text, result.modifiedMs ?? null);
        const host = hostRef.current;
        const manager = lspRef.current;
        if (!host || !manager) return;

        destroyViewFor(relPath);
        const container = document.createElement("div");
        container.className = "lunee-cm-pane";
        host.appendChild(container);

        const isTs = isTsLanguagePath(relPath);
        const lspTarget = isTs ? null : lspTargetForPath(relPath);
        const appearance = new Compartment();
        const wrap = new Compartment();

        let tsSession: TsFeatureSession | null = null;
        const completionExtras: Extension[] = [];
        const widgetExtras: Extension[] = [];
        const extraLspExtensions: Extension[] = [];

        if (isTs) {
          const fsPath = toFsPath(cwd, relPath);
          tsSession = new TsFeatureSession({
            engine: getTsEngine(),
            absPath: fsPath,
            getView: () => viewsRef.current.get(relPath)?.view ?? null,
            onOpenAtOffset: async (targetPath, offset) => {
              const norm = normalizeVirtualPath(targetPath);
              const normCwd = normalizeVirtualPath(cwd);
              const rel = norm.startsWith(`${normCwd}/`) ? norm.slice(normCwd.length + 1) : targetPath;
              const targetView = await openFileAtImpl(rel);
              if (!targetView) return;
              const pos = Math.max(0, Math.min(offset, targetView.state.doc.length));
              targetView.dispatch({
                selection: { anchor: pos },
                effects: EditorView.scrollIntoView(pos, { y: "center" }),
              });
              targetView.focus();
            },
            applySpanChanges,
          });
          tsSession.sync(text);
          tsSession.scheduleWarm(100);
          completionExtras.push(
            codeCompletionExtension(),
            backendCompletionFacet.of(tsSession.completionSource),
          );
          widgetExtras.push(
            codeActionsExtension(tsSession.codeActionProvider),
            inlayHintsExtension(tsSession.inlayHintProvider),
          );
          extraLspExtensions.push(...tsSession.editorExtensions);
        } else if (lspTarget) {
          completionExtras.push(
            codeCompletionExtension(),
            backendCompletionFacet.of(createLspCompletionSource()),
            completionKeywordsFacet.of(keywordsForLanguageKey(lspTarget.serverKey)),
          );
          widgetExtras.push(
            codeActionsExtension(lspCodeActionProvider((edit) => manager.applyWorkspaceEdit(edit as Parameters<CmLspManager["applyWorkspaceEdit"]>[0]))),
            inlayHintsExtension(lspInlayHintProvider()),
          );
        } else {
          completionExtras.push(
            codeCompletionExtension(),
            backendCompletionFacet.of(null),
            completionKeywordsFacet.of(keywordsForLanguageKey(language)),
          );
          widgetExtras.push(codeActionsExtension(null), inlayHintsExtension(null));
        }

        const extensions: Extension[] = [
          baseEditorExtensions(),
          gitDiffGutterExtension(),
          ...completionExtras,
          ...widgetExtras,
          appearance.of([uiThemeExtension(isDarkRef.current), syntaxThemeExtension(isDarkRef.current)]),
          wrap.of(codeWrapRef.current ? EditorView.lineWrapping : []),
          ...extraLspExtensions,
          Prec.highest(
            keymap.of([
              {
                key: "Mod-s",
                preventDefault: true,
                run: () => {
                  saveRef.current(false);
                  return true;
                },
              },
              {
                key: "Mod-p",
                preventDefault: true,
                run: () => {
                  quickOpenRef.current();
                  return true;
                },
              },
              {
                key: "Shift-Alt-f",
                preventDefault: true,
                run: () => {
                  formatRef.current();
                  return true;
                },
              },
            ]),
          ),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) {
              const value = u.state.doc.toString();
              tsSession?.sync(value);
              const cur = docsRef.current.get(relPath);
              if (cur) syncSnapshot(relPath, { ...cur, draft: value, dirty: value !== cur.savedText });
            }
            if (u.docChanged || u.selectionSet) {
              if (activePathRef.current === relPath) {
                const pos = u.state.selection.main.head;
                const lineObj = u.state.doc.lineAt(pos);
                setCursor({ line: lineObj.number, col: pos - lineObj.from + 1 });
              }
            }
          }),
        ];
        if (grammarExt) extensions.push(grammarExt);

        const view = new EditorView({
          state: EditorState.create({ doc: text, extensions }),
          parent: container,
        });
        const uri = pathToFileUri(cwd, relPath);
        const entry: ViewEntry = {
          view,
          container,
          uri,
          fsPath: toFsPath(cwd, relPath),
          isTs,
          appearance,
          wrap,
          tsSession,
        };
        viewsRef.current.set(relPath, entry);
        const doc: OpenDoc = {
          path: relPath,
          language,
          savedText,
          draft: text,
          modifiedMs,
          loading: false,
          error: result.content.truncated ? t("editor.truncated") : null,
          conflict,
          dirty: text !== savedText,
        };
        syncSnapshot(relPath, doc);
        updateViewVisibility(activePathRef.current, Object.fromEntries(docsRef.current));
        if (activePathRef.current === relPath) setCursor({ line: 1, col: 1 });
        void attachLspForEntry(relPath, entry);
      } catch (err) {
        if (isStale()) return;
        syncSnapshot(relPath, { ...placeholder, loading: false, error: errorMessage(err) });
      }
    })().finally(() => {
      if (loadPromisesRef.current.get(relPath) === task) loadPromisesRef.current.delete(relPath);
    });

    loadPromisesRef.current.set(relPath, task);
    return task;
  };

  useEffect(() => {
    if (!activePath) return;
    const entry = viewsRef.current.get(activePath);
    if (entry) {
      const doc = docsRef.current.get(activePath);
      if (doc && !doc.loading && !doc.error) return;
    }
    void loadDoc(activePath).then(() => {
      applyTabJumpIfNeeded();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath]);

  useEffect(() => {
    applyTabJumpIfNeeded();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab?.jumpSeq]);

  const lastJumpKeyRef = useRef("");
  const applyTabJumpIfNeeded = () => {
    const active = activePathRef.current;
    if (!active || !tab?.jumpLine || tab.activeFile !== active) return;
    const key = `${active}:${tab.jumpSeq ?? 0}:${tab.jumpLine}:${tab.jumpCol ?? 1}`;
    if (lastJumpKeyRef.current === key) return;
    const entry = viewsRef.current.get(active);
    if (!entry) return;
    lastJumpKeyRef.current = key;
    const pos = positionForLineCol(entry.view.state, tab.jumpLine, tab.jumpCol ?? 1);
    entry.view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
    entry.view.focus();
  };

  const saveActive = async (force = false) => {
    const path = activePathRef.current;
    if (!path || saving) return;
    const doc = docsRef.current.get(path);
    if (!doc || doc.loading || doc.error) return;
    const currentView = viewsRef.current.get(path)?.view;
    const savedContent = currentView ? currentView.state.doc.toString() : doc.draft;
    setSaving(true);
    try {
      const res = await client().request("workspace.writeFile", {
        cwd,
        path,
        content: savedContent,
        expectedModifiedMs: force ? null : doc.modifiedMs,
      });
      const viewNow = viewsRef.current.get(path)?.view;
      const latest = docsRef.current.get(path);
      if (res.conflict) {
        if (latest) syncSnapshot(path, { ...latest, conflict: true });
        toast.error(t("editor.conflictToast"));
        return;
      }
      if (latest) {
        const draftNow = viewNow ? viewNow.state.doc.toString() : latest.draft;
        syncSnapshot(path, {
          ...latest,
          savedText: savedContent,
          draft: draftNow,
          modifiedMs: res.modifiedMs ?? null,
          dirty: draftNow !== savedContent,
          conflict: false,
        });
      }
      const target = lspTargetForPath(path);
      const lspSession = target && !isTsLanguagePath(path) ? lspRef.current?.getSession(target.serverKey) : null;
      lspSession?.didSave(pathToFileUri(cwd, path), savedContent);
      void actions.refreshGitStatus(cwd);
      gitDiffRef.current(path);
      toast.success(t("editor.saved"));
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };
  saveRef.current = (force) => void saveActive(force);

  const selectFile = (path: string) => {
    activePathRef.current = path;
    setActivePath(path);
    actions.openFileInEditorTab(tabRoot, editorId, cwd, path);
  };

  const closeFile = (path: string) => {
    const doc = docsRef.current.get(path);
    if ((doc?.dirty || getEditorDraft(editorId, path)) && !window.confirm(t("editor.confirmCloseFile", { name: basename(path) }))) {
      return;
    }
    loadSeqRef.current.set(path, (loadSeqRef.current.get(path) ?? 0) + 1);
    destroyViewFor(path);
    setEditorDraft(editorId, path, null);
    docsRef.current.delete(path);
    setDocsSnapshot(Object.fromEntries(docsRef.current));
    const remaining = openPathsRef.current.filter((p) => p !== path);
    const idx = openPathsRef.current.indexOf(path);
    openPathsRef.current = remaining;
    setOpenPaths(remaining);
    if (activePathRef.current === path) {
      const next = remaining[Math.min(idx, remaining.length - 1)] ?? null;
      activePathRef.current = next;
      setActivePath(next);
    }
    updateViewVisibility(activePathRef.current, Object.fromEntries(docsRef.current));
    actions.closeFileInEditorTab(tabRoot, editorId, path);
  };

  const activeDoc = activePath ? docsSnapshot[activePath] : undefined;

  const refreshGitDiff = async (relPath: string, storeDiff = false) => {
    if (storeDiff) setDiffLoading(true);
    try {
      const res = await client().request("workspace.gitDiff", { cwd, path: relPath, compareHead: true });
      const entry = viewsRef.current.get(relPath);
      if (entry) {
        const changes = res.diff ? parseUnifiedDiffLines(res.diff) : [];
        entry.view.dispatch({ effects: setGitLineChanges.of(changes) });
      }
      if (storeDiff && activePathRef.current === relPath) setDiffText(res.diff ?? null);
    } catch {
      const entry = viewsRef.current.get(relPath);
      if (entry) entry.view.dispatch({ effects: setGitLineChanges.of([]) });
      if (storeDiff && activePathRef.current === relPath) setDiffText(null);
    } finally {
      if (storeDiff) setDiffLoading(false);
    }
  };
  gitDiffRef.current = (relPath) => void refreshGitDiff(relPath, diffMode);

  useEffect(() => {
    if (!activePath || !activeDoc || activeDoc.loading || activeDoc.error) return;
    void refreshGitDiff(activePath, diffMode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath, activeDoc?.savedText, diffMode, cwd]);

  useEffect(() => {
    if (!activePath || !activeDoc || activeDoc.loading || activeDoc.error) {
      setFileSymbols([]);
      return;
    }
    const timer = window.setTimeout(() => {
      const entry = viewsRef.current.get(activePath);
      if (!entry) return;
      void fetchDocumentSymbols(entry.view).then((syms) => {
        if (mountedRef.current && activePathRef.current === activePath) setFileSymbols(syms);
      });
    }, 260);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath, activeDoc?.draft, activeDoc?.loading, activeDoc?.error, lspStates]);

  const formatActive = async () => {
    const path = activePathRef.current;
    if (!path) return;
    const entry = viewsRef.current.get(path);
    if (!entry) return;
    const plugin = LSPPlugin.get(entry.view);
    if (!plugin || !plugin.client.serverCapabilities?.documentFormattingProvider) {
      toast.info(t("editor.formatUnavailable"));
      return;
    }
    try {
      plugin.client.sync();
      const res = (await plugin.client.request("textDocument/formatting", {
        textDocument: { uri: plugin.uri },
        options: { tabSize: 2, insertSpaces: true },
      })) as TextEdit[] | null;
      if (Array.isArray(res) && res.length > 0) {
        const changes = editsToChanges(entry.view.state.doc.toString(), res);
        if (changes.length > 0) entry.view.dispatch({ changes, userEvent: "input.format" });
      }
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  formatRef.current = () => void formatActive();
  quickOpenRef.current = () => setQuickOpenVisible(true);

  const queryWsSymbols = async (query: string) => {
    const path = activePathRef.current;
    const entry = path ? viewsRef.current.get(path) : undefined;
    if (!entry) return [];
    return fetchWorkspaceSymbols(entry.view, query);
  };

  const breadcrumbs = activeDoc && !diffMode ? breadcrumbPathAtLine(fileSymbols, cursor.line) : [];

  const activeIsTs = activePath ? isTsLanguagePath(activePath) : false;
  const activeTarget = activePath && !activeIsTs ? lspTargetForPath(activePath) : null;
  const activeLsp = activeTarget ? lspStates[activeTarget.serverKey] : undefined;

  const handleServerChanged = (language: string, installed: boolean) => {
    if (!installed) {
      lspRef.current?.closeByServerKey(language);
      return;
    }
    const canonicalKey = language === "javascript" ? "typescript" : language;
    for (const [path, entry] of viewsRef.current) {
      const target = lspTargetForPath(path);
      if (entry.isTs || !target) continue;
      if (target.serverKey === language || target.serverKey === canonicalKey) {
        if (!LSPPlugin.get(entry.view)) void attachLspForEntry(path, entry);
      }
    }
  };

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

        <div className="relative flex h-8 shrink-0 items-center justify-between gap-2 border-b bg-muted/20 px-2">
          <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto no-scrollbar">
            {openPaths.map((p) => {
              const doc = docsSnapshot[p];
              const isActive = p === activePath;
              return (
                <div
                  key={p}
                  className={cn(
                    "group/ftab relative flex h-6 max-w-48 shrink-0 items-center rounded-full px-2.5 text-xs transition-colors",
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
                    {doc?.dirty || getEditorDraft(editorId, p) ? <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-label={t("editor.unsaved")} /> : null}
                  </button>
                  <button
                    type="button"
                    aria-label={t("editor.closeFile")}
                    onClick={() => closeFile(p)}
                    className="absolute inset-y-0 end-1 my-auto inline-flex size-4 cursor-pointer items-center justify-center rounded-full text-muted-foreground opacity-60 hover:bg-foreground/10 hover:text-foreground hover:opacity-100"
                  >
                    <XIcon className="size-3" />
                  </button>
                </div>
              );
            })}
          </div>
          {activeDoc ? (
            <div className="flex shrink-0 items-center gap-1">
              <Tip label={`${t("editor.quickOpen")} (⌘/Ctrl+P)`}>
                <Button size="icon-xs" variant="ghost" aria-label={t("editor.quickOpen")} onClick={() => setQuickOpenVisible(true)}>
                  <SearchIcon className="size-3.5" />
                </Button>
              </Tip>
              <Tip label={t("editor.diffView")}>
                <Button
                  size="icon-xs"
                  variant={diffMode ? "secondary" : "ghost"}
                  aria-label={t("editor.diffView")}
                  onClick={() => setDiffMode((v) => !v)}
                >
                  <GitCompareIcon className="size-3.5" />
                </Button>
              </Tip>
              <Tip label={`${t("editor.format")} (Shift+Alt+F)`}>
                <Button size="icon-xs" variant="ghost" aria-label={t("editor.format")} onClick={() => void formatActive()}>
                  <SparklesIcon className="size-3.5" />
                </Button>
              </Tip>
              <Tip label={t("editor.lspManage")}>
                <Button
                  size="icon-xs"
                  data-lsp-menu-trigger
                  variant={lspMenuOpen ? "secondary" : "ghost"}
                  aria-label={t("editor.lspManage")}
                  onClick={() => setLspMenuOpen((v) => !v)}
                >
                  <PlugIcon className="size-3.5" />
                </Button>
              </Tip>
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
          {lspMenuOpen ? (
            <LspServersMenu
              cwd={cwd}
              onClose={() => setLspMenuOpen(false)}
              onServerChanged={handleServerChanged}
            />
          ) : null}
        </div>

        {breadcrumbs.length > 0 ? (
          <div className="flex h-6 shrink-0 items-center gap-0.5 overflow-x-auto border-b bg-transparent px-3 text-[11px] text-muted-foreground no-scrollbar">
            {breadcrumbs.map((sym, idx) => (
              <span key={`${sym.name}-${sym.line}`} className="inline-flex shrink-0 items-center gap-0.5">
                {idx > 0 ? <ChevronRightIcon className="size-3 opacity-50" /> : null}
                <button
                  type="button"
                  onClick={() => {
                    if (activePath) void openFileAtImpl(activePath, sym.line, sym.col);
                  }}
                  className="cursor-pointer rounded px-1 py-0.5 font-mono hover:bg-accent/60 hover:text-foreground"
                >
                  {sym.name}
                </button>
              </span>
            ))}
          </div>
        ) : null}

        {activeDoc?.conflict ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-warning/10 px-3 py-1.5 text-xs text-warning-foreground">
            <span className="flex items-center gap-1.5">
              <AlertTriangleIcon className="size-3.5 shrink-0" />
              {t("editor.conflictBanner")}
            </span>
            <div className="flex items-center gap-1.5">
              <Button size="xs" variant="outline" onClick={() => void loadDoc(activeDoc.path, true)}>{t("editor.reload")}</Button>
              <Button size="xs" variant="default" onClick={() => void saveActive(true)}>{t("editor.overwrite")}</Button>
            </div>
          </div>
        ) : null}

        <div className="relative min-h-0 flex-1 bg-transparent">
          <div ref={hostRef} className={cn("lunee-cm-host h-full w-full", (diffMode || !activePath || activeDoc?.loading || activeDoc?.error) && "invisible")} />
          {diffMode && activePath ? (
            <div className="absolute inset-0 overflow-auto bg-transparent">
              {diffLoading ? (
                <div className="flex h-full items-center justify-center">
                  <Spinner className="size-5 text-muted-foreground" />
                </div>
              ) : diffText ? (
                <SplitDiffView diff={diffText} wrap={codeWrap} />
              ) : (
                <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
                  {t("editor.diffEmpty")}
                </div>
              )}
            </div>
          ) : !activePath ? (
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
            {activeIsTs ? (
              <span className="inline-flex items-center gap-1 text-success-foreground">
                <span className="size-1.5 rounded-full bg-emerald-500" />
                <span>TypeScript</span>
              </span>
            ) : activeTarget ? (
              <button
                type="button"
                title={activeLsp?.detail}
                onClick={() => void lspRef.current?.ensureSession(activeTarget.serverKey)}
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
      {quickOpenVisible ? (
        <QuickOpenOverlay
          cwd={cwd}
          openPaths={openPaths}
          activePath={activePath}
          fileSymbols={fileSymbols}
          queryWorkspaceSymbols={queryWsSymbols}
          onOpenFile={(relPath, line, col) => {
            setDiffMode(false);
            void openFileAtImpl(relPath, line, col);
          }}
          onClose={() => setQuickOpenVisible(false)}
        />
      ) : null}
    </div>
  );
}
