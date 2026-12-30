export interface TerminalTab {
  id: string;
  title: string;
  cwd: string;
  shell?: string;
  initialCommand?: string;
  persistent?: boolean;
  backend?: string;
  createdAt?: number;
}

const TERMINAL_TABS_KEY = "lunee:terminal-tabs";
const LAST_DOCK_TAB_KEY = "lunee:last-dock-tab";
type DockTab = "files" | "changes" | "terminal";

export function loadLastDockTab(): DockTab {
  try {
    const raw = localStorage.getItem(LAST_DOCK_TAB_KEY);
    if (raw === "files" || raw === "changes" || raw === "terminal") return raw;
  } catch {
    // Ignore storage errors.
  }
  return "files";
}

export function saveLastDockTab(tab: DockTab) {
  try {
    localStorage.setItem(LAST_DOCK_TAB_KEY, tab);
  } catch {
    // Ignore storage errors.
  }
}

export function loadTerminalTabs(): Record<string, TerminalTab[]> {
  try {
    const raw = localStorage.getItem(TERMINAL_TABS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, TerminalTab[]> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(v)) continue;
      const valid = v.filter(
        (item): item is TerminalTab =>
          !!item &&
          typeof item === "object" &&
          typeof (item as TerminalTab).id === "string" &&
          !(item as TerminalTab).id.startsWith("pending-") &&
          typeof (item as TerminalTab).title === "string" &&
          typeof (item as TerminalTab).cwd === "string",
      );
      if (valid.length > 0) out[k] = valid;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveTerminalTabs(map: Record<string, TerminalTab[]>) {
  try {
    localStorage.setItem(TERMINAL_TABS_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

export interface EditorTab {
  id: string;
  title: string;
  cwd: string;
  files: string[];
  activeFile: string | null;
  /** Opened for a file outside the project: language servers do not index the folder by themselves. */
  standalone?: boolean;
  jumpLine?: number;
  jumpCol?: number;
  jumpSeq?: number;
  createdAt?: number;
}

const EDITOR_TABS_KEY = "lunee:editor-tabs";

export function loadEditorTabs(): Record<string, EditorTab[]> {
  try {
    const raw = localStorage.getItem(EDITOR_TABS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, EditorTab[]> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(v)) continue;
      const valid = v.filter(
        (item): item is EditorTab =>
          !!item &&
          typeof item === "object" &&
          typeof (item as EditorTab).id === "string" &&
          typeof (item as EditorTab).title === "string" &&
          typeof (item as EditorTab).cwd === "string" &&
          Array.isArray((item as EditorTab).files),
      );
      if (valid.length > 0) out[k] = valid;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveEditorTabs(map: Record<string, EditorTab[]>) {
  try {
    localStorage.setItem(EDITOR_TABS_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}
