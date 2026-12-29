import { useEffect, useSyncExternalStore } from "react";
import { basename } from "./format";

export type DesktopPlatform = "windows" | "macos" | "linux" | "web";
/** `custom`: frameless window, Lunee draws the caption buttons. `overlay`: native traffic lights
 * over the web content. `native`: the OS title bar. `web`: a browser or a paired device. */
export type DesktopChromeMode = "custom" | "overlay" | "native" | "web";

export interface DesktopChromeState {
  platform: DesktopPlatform;
  chrome: DesktopChromeMode;
  maximized: boolean;
  /** macOS full screen, where the traffic lights leave the title strip. */
  fullscreen: boolean;
  embeddedCore: boolean;
  /** The desktop window is hidden in the tray, which the WebView may not report as hidden. */
  hidden: boolean;
}

export interface DesktopHostsSnapshot {
  localName: string;
  localOrigin: string;
  activeOrigin: string;
  hosts: string[];
}

declare global {
  interface Window {
    __LUNEE_DESKTOP__?: { platform?: string; chrome?: string; maximized?: boolean; fullscreen?: boolean; embeddedCore?: boolean };
    __LUNEE_HOSTS__?: DesktopHostsSnapshot;
    __TAURI_INTERNALS__?: {
      invoke?: (cmd: string, args?: Record<string, unknown> | ArrayBuffer) => Promise<unknown>;
      transformCallback?: (callback: (event: { payload: unknown }) => void, once?: boolean) => number;
    };
  }
}

const WEB: DesktopChromeState = { platform: "web", chrome: "web", maximized: false, fullscreen: false, embeddedCore: false, hidden: false };

function detect(): DesktopChromeState {
  const injected = window.__LUNEE_DESKTOP__;
  if (injected) {
    const platform = injected.platform === "windows" || injected.platform === "macos" ? injected.platform : "linux";
    const chrome = injected.chrome === "custom" || injected.chrome === "overlay" ? injected.chrome : "native";
    return {
      platform,
      chrome,
      maximized: injected.maximized === true,
      fullscreen: injected.fullscreen === true,
      embeddedCore: injected.embeddedCore === true,
      hidden: false,
    };
  }
  const params = new URLSearchParams(location.search);
  if (import.meta.env.DEV || import.meta.env.VITE_MOCK === "1" || params.get("mock") === "1") {
    const preview = params.get("chrome");
    if (preview === "windows") return { ...WEB, platform: "windows", chrome: "custom" };
    if (preview === "macos") return { ...WEB, platform: "macos", chrome: "overlay" };
  }
  return WEB;
}

let state = detect();
const listeners = new Set<() => void>();
document.documentElement.dataset.chrome = state.chrome;

function setWindowState(patch: Partial<Pick<DesktopChromeState, "maximized" | "fullscreen" | "hidden">>) {
  const next = { ...state, ...patch };
  if (next.maximized === state.maximized && next.fullscreen === state.fullscreen && next.hidden === state.hidden) return;
  state = next;
  for (const listener of listeners) listener();
}

window.addEventListener("lunee:window-state", (event) => {
  const detail = (event as CustomEvent<{ maximized?: unknown; fullscreen?: unknown; hidden?: unknown }>).detail;
  if (typeof detail?.maximized === "boolean") setWindowState({ maximized: detail.maximized });
  if (typeof detail?.fullscreen === "boolean") setWindowState({ fullscreen: detail.fullscreen });
  if (typeof detail?.hidden === "boolean") setWindowState({ hidden: detail.hidden });
});

/**
 * The desktop shell only honours its own commands (recovery, downloads, fonts, login items) while the
 * window shows the embedded core on loopback. A desktop window that opened a paired remote host still
 * carries the desktop chrome, but those commands are refused there, so use browser behaviour instead.
 */
export function isLocalDesktopShell() {
  if (state.chrome === "web" || !window.__TAURI_INTERNALS__?.invoke) return false;
  return /^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname);
}

export function subscribeDesktopChrome(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getDesktopChrome(): DesktopChromeState {
  return state;
}

async function invokeWindow(cmd: string): Promise<unknown> {
  if (state.chrome === "web") return undefined;
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (!invoke) return undefined;
  try {
    return await invoke(`plugin:window|${cmd}`, { label: "main" });
  } catch {
    return undefined;
  }
}

export const startWindowDragging = () => invokeWindow("start_dragging");
export const minimizeWindow = () => invokeWindow("minimize");
export const toggleMaximizeWindow = () => invokeWindow("toggle_maximize");
export const closeWindow = () => invokeWindow("close");

export async function setDesktopZoom(factor: number): Promise<boolean> {
  if (state.chrome === "web") return false;
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (!invoke) return false;
  try {
    await invoke("plugin:webview|set_webview_zoom", { label: "main", value: factor });
    document.documentElement.style.setProperty("--desktop-zoom", String(factor));
    return true;
  } catch {
    return false;
  }
}

let fontFamilies: Promise<string[]> | null = null;

export function listSystemFontFamilies(): Promise<string[]> {
  if (!isLocalDesktopShell()) return Promise.resolve([]);
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (!invoke) return Promise.resolve([]);
  fontFamilies ??= invoke("list_font_families").then(
    (result) => (Array.isArray(result) ? result.filter((family): family is string => typeof family === "string") : []),
    (error: unknown) => {
      fontFamilies = null;
      throw error;
    },
  );
  return fontFamilies;
}

/** Whether the desktop app starts in the tray at sign-in; null outside the desktop shell. */
export async function getLaunchAtLogin(): Promise<boolean | null> {
  if (!isLocalDesktopShell()) return null;
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (!invoke) return null;
  try {
    const result = await invoke("launch_at_login");
    return typeof result === "boolean" ? result : null;
  } catch {
    return null;
  }
}

/** Returns the state the system reports after the change. */
export async function setLaunchAtLogin(enabled: boolean): Promise<boolean> {
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (!isLocalDesktopShell() || !invoke) throw new Error("Only available in the desktop app");
  return (await invoke("set_launch_at_login", { enabled })) === true;
}

export function canPickSystemFolder() {
  return state.chrome !== "web" && !!window.__TAURI_INTERNALS__?.invoke;
}

export function canOpenRemoteHost() {
  return state.chrome !== "web" && !!window.__TAURI_INTERNALS__?.invoke;
}

const hostListeners = new Set<() => void>();
let hostsSnapshot: DesktopHostsSnapshot | null = window.__LUNEE_HOSTS__ ?? null;

window.addEventListener("lunee:hosts-changed", () => {
  hostsSnapshot = window.__LUNEE_HOSTS__ ?? null;
  for (const listener of hostListeners) listener();
});

export function getDesktopHosts(): DesktopHostsSnapshot | null {
  return hostsSnapshot ?? window.__LUNEE_HOSTS__ ?? null;
}

export function useDesktopHosts(): DesktopHostsSnapshot | null {
  return useSyncExternalStore(
    (listener) => {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    },
    getDesktopHosts,
    () => null,
  );
}

export function switchToLocalHost(openAdd = false) {
  location.assign(`http://lunee-host.invalid/local${openAdd ? "?add=1" : ""}`);
}

export async function switchToRemoteHost(origin: string, session?: string) {
  if (isLocalDesktopShell()) {
    await window.__TAURI_INTERNALS__!.invoke!("open_host", { address: origin, session: session ?? null });
    return;
  }
  location.assign(`http://lunee-host.invalid/switch?origin=${encodeURIComponent(origin)}`);
}

export async function syncDesktopHosts(hosts: string[]) {
  if (!isLocalDesktopShell()) return;
  try {
    await window.__TAURI_INTERNALS__!.invoke!("sync_hosts", { hosts });
  } catch {
    // Older desktop shells ignore host sync until updated.
  }
}

export async function pickSystemFolder(defaultPath?: string): Promise<string | null> {
  if (state.chrome === "web") return null;
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (!invoke) return null;
  try {
    const result = await invoke("plugin:dialog|open", {
      options: {
        directory: true,
        multiple: false,
        ...(defaultPath ? { defaultPath } : {}),
      },
    });
    if (typeof result === "string" && result.trim()) return result;
    if (Array.isArray(result) && typeof result[0] === "string" && result[0].trim()) return result[0];
    return null;
  } catch {
    return null;
  }
}

/** Absolute paths chosen in the system file dialog. Empty outside the desktop shell. */
export async function pickSystemFiles(): Promise<string[]> {
  if (state.chrome === "web") return [];
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (!invoke) return [];
  try {
    const result = await invoke("plugin:dialog|open", { options: { multiple: true } });
    const paths = Array.isArray(result) ? result : [result];
    return paths.filter((path): path is string => typeof path === "string" && path.trim() !== "");
  } catch {
    return [];
  }
}

/**
 * Opens the native file picker through the approved-window command and grants single-use read
 * access for the chosen files. Throws if the desktop shell is too old to expose `pick_files`.
 */
export async function pickRemoteFiles(): Promise<string[]> {
  const invoke = state.chrome !== "web" ? window.__TAURI_INTERNALS__?.invoke : undefined;
  if (!invoke) throw new Error("Desktop picker unavailable");
  const result = await invoke("pick_files");
  return Array.isArray(result) ? result.filter((path): path is string => typeof path === "string" && path.trim() !== "") : [];
}

function mimeFromFileName(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  return "";
}

/** Reads bytes of a file explicitly dropped or picked in this desktop window. */
export async function readGrantedFile(path: string): Promise<File> {
  const invoke = state.chrome !== "web" ? window.__TAURI_INTERNALS__?.invoke : undefined;
  if (!invoke) throw new Error("Desktop file read unavailable");
  const data = await invoke("read_granted_file", { path });
  if (!(data instanceof ArrayBuffer)) throw new Error("Unexpected file payload");
  const name = basename(path) || "file";
  return new File([data], name, { type: mimeFromFileName(name) });
}

/** The image on the clipboard when the webview withholds it from the page, as WebKitGTK does before 2.54.1. */
export async function readClipboardImage(): Promise<File | null> {
  const invoke = state.platform === "linux" ? window.__TAURI_INTERNALS__?.invoke : undefined;
  if (!invoke) return null;
  const png = await invoke("clipboard_image");
  return png instanceof ArrayBuffer && png.byteLength > 0 ? new File([png], "image.png", { type: "image/png" }) : null;
}

export type FileDropEvent = { kind: "over" } | { kind: "leave" } | { kind: "drop"; paths: string[] };

/**
 * The desktop webview handles file drops natively and reports absolute paths; HTML drop
 * events carry no paths there. Returns an unsubscribe function, or null outside the shell.
 */
export function listenFileDrops(handler: (event: FileDropEvent) => void): (() => void) | null {
  if (state.chrome === "web") return null;
  const internals = window.__TAURI_INTERNALS__;
  const invoke = internals?.invoke;
  const transform = internals?.transformCallback;
  if (!invoke || !transform) return null;
  let listening = true;
  const subscriptions = (
    [
      ["tauri://drag-enter", () => handler({ kind: "over" })],
      ["tauri://drag-over", () => handler({ kind: "over" })],
      ["tauri://drag-leave", () => handler({ kind: "leave" })],
      [
        "tauri://drag-drop",
        (payload: unknown) => {
          const paths = (payload as { paths?: unknown } | null)?.paths;
          handler({ kind: "drop", paths: Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string") : [] });
        },
      ],
    ] as const
  ).map(([event, callback]) => {
    const id = transform((message) => {
      if (listening) callback(message.payload);
    });
    return invoke("plugin:event|listen", { event, target: { kind: "Any" }, handler: id })
      .then((eventId) => ({ event, eventId }))
      .catch(() => null);
  });
  return () => {
    listening = false;
    for (const subscription of subscriptions) {
      void subscription.then((active) => {
        if (active) void invoke("plugin:event|unlisten", { event: active.event, eventId: active.eventId }).catch(() => {});
      });
    }
  };
}

async function queryWindowFlag(command: "is_maximized" | "is_fullscreen"): Promise<boolean | undefined> {
  const result = await invokeWindow(command);
  return typeof result === "boolean" ? result : undefined;
}

export function useDesktopChrome(): DesktopChromeState {
  const current = useSyncExternalStore(subscribeDesktopChrome, getDesktopChrome);
  const chrome = current.chrome;
  useEffect(() => {
    if (chrome === "custom") {
      void queryWindowFlag("is_maximized").then((maximized) => {
        if (maximized !== undefined) setWindowState({ maximized });
      });
    } else if (chrome === "overlay") {
      void queryWindowFlag("is_fullscreen").then((fullscreen) => {
        if (fullscreen !== undefined) setWindowState({ fullscreen });
      });
    }
  }, [chrome]);
  return current;
}
